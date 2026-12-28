/**
 * Freemius integration.
 *
 * Freemius is the merchant of record. A paid plan is represented by a Freemius
 * "license"; this module keeps the matching Nexlance user in step with it.
 * The license is always re-read from the Freemius API before access changes, so
 * webhook payloads, URLs and browser data are never trusted on their own.
 */
const crypto = require('crypto');
const { getProductByCode } = require('../../billing-catalog.js');
const {
    findUserDocumentByEmail,
    queryCollectionDocuments,
    recordTemplateEntitlement,
    updateUserByEmail,
    upsertPaymentRecord,
    upsertWebhookEvent
} = require('./firebase-service');

const API_BASE_URL = 'https://api.freemius.com/v1';
const CHECKOUT_BASE_URL = 'https://checkout.freemius.com';
const SANDBOX_ENVIRONMENT = 1;
const FREEMIUS_CYCLES = { monthly: 'monthly', yearly: 'annual', one_time: 'lifetime' };

function env(name, fallback = '') {
    return String(process.env[name] || fallback).trim();
}

// IDs are public (they appear in checkout links). The keys are secret.
function getConfig() {
    return {
        productId: env('FREEMIUS_PRODUCT_ID', '47890'),
        apiKey: env('FREEMIUS_API_KEY'),
        secretKey: env('FREEMIUS_SECRET_KEY'),
        publicKey: env('FREEMIUS_PUBLIC_KEY'),
        sandbox: env('FREEMIUS_SANDBOX').toLowerCase() === 'true',
        planIds: {
            plus: env('FREEMIUS_PLAN_PLUS', '84391'),
            pro: env('FREEMIUS_PLAN_PRO', '84392'),
            business: env('FREEMIUS_PLAN_BUSINESS', '84390')
        }
    };
}

// One-time template packs are a separate Freemius product with its own keys.
function getTemplatesConfig() {
    return {
        productId: env('FREEMIUS_TEMPLATES_PRODUCT_ID', '51444'),
        apiKey: env('FREEMIUS_TEMPLATES_API_KEY'),
        secretKey: env('FREEMIUS_TEMPLATES_SECRET_KEY'),
        publicKey: env('FREEMIUS_TEMPLATES_PUBLIC_KEY'),
        sandbox: env('FREEMIUS_SANDBOX').toLowerCase() === 'true',
        planIds: {
            templates_1: env('FREEMIUS_PLAN_TEMPLATES_1', '91344'),
            templates_4: env('FREEMIUS_PLAN_TEMPLATES_4', '91345'),
            templates_8: env('FREEMIUS_PLAN_TEMPLATES_8', '91346')
        }
    };
}

function isFreemiusProduct(productCode) {
    const product = getProductByCode(productCode);
    return Boolean(product
        && product.billingType === 'subscription'
        && getConfig().planIds[product.planCode]);
}

// Checkout stays off until the server is able to grant what was paid for.
function isFreemiusConfigured(config = getConfig()) {
    return Boolean(config.apiKey && config.secretKey && (!config.sandbox || config.publicKey));
}

function toIso(value) {
    const raw = String(value || '').trim();
    if (!raw) return '';
    const hasZone = /(z|[+-]\d{2}:?\d{2})$/i.test(raw);
    const date = new Date(hasZone ? raw : `${raw.replace(' ', 'T')}Z`);
    return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

async function apiRequest(pathname, options = {}) {
    const config = options.config || getConfig();
    if (!config.apiKey) throw new Error('The Freemius API key is not set.');

    const response = await fetch(`${API_BASE_URL}/products/${config.productId}${pathname}`, {
        method: options.method || 'GET',
        headers: {
            Accept: 'application/json',
            Authorization: `Bearer ${config.apiKey}`,
            ...(options.body ? { 'Content-Type': 'application/json' } : {})
        },
        body: options.body ? JSON.stringify(options.body) : undefined
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
        const error = new Error((data && data.error && data.error.message) || `Freemius request failed (${response.status}).`);
        error.httpStatus = response.status;
        throw error;
    }
    return data;
}

async function apiRequestOrNull(pathname, options = {}) {
    try {
        return await apiRequest(pathname, options);
    } catch (error) {
        if (error.httpStatus === 404) return null;
        throw error;
    }
}

function toNumericId(value) {
    const id = String(value || '').trim();
    if (!/^\d+$/.test(id)) throw new Error('A valid Freemius license ID is required.');
    return id;
}

function getSandboxParams(config) {
    const ctx = String(Math.floor(Date.now() / 1000));
    const token = crypto.createHash('md5')
        .update(`${ctx}${config.productId}${config.secretKey}${config.publicKey}checkout`)
        .digest('hex');
    return { sandbox: token, s_ctx_ts: ctx };
}

function buildCheckoutUrl(product, userEmail, config = getConfig()) {
    const url = new URL(`${CHECKOUT_BASE_URL}/product/${config.productId}/plan/${config.planIds[product.planCode]}/`);
    url.searchParams.set('user_email', userEmail);
    url.searchParams.set('readonly_user', 'true');
    url.searchParams.set('billing_cycle', FREEMIUS_CYCLES[product.billingCycle] || 'monthly');
    url.searchParams.set('currency', String(product.currency || 'gbp').toLowerCase());
    if (config.sandbox) {
        Object.entries(getSandboxParams(config)).forEach(([key, value]) => url.searchParams.set(key, value));
    }
    return url.toString();
}

function isLicenseActive(license) {
    if (!license) return false;
    if (license.is_cancelled === true || license.is_canceled === true) return false;
    const expiration = toIso(license.expiration);
    return !license.expiration || (Boolean(expiration) && new Date(expiration).getTime() > Date.now());
}

function isUsableEnvironment(license) {
    return Number(license.environment || 0) !== SANDBOX_ENVIRONMENT || getConfig().sandbox;
}

// userEmail must come from a verified sign-in: upgrade links act on a saved subscription.
async function createFreemiusCheckout({ product, userEmail }) {
    if (!isFreemiusConfigured()) {
        throw new Error('Checkout is not available right now. Please try again later.');
    }

    const userDoc = await findUserDocumentByEmail(userEmail);
    if (!userDoc) throw new Error('Create your account first before starting checkout.');

    // Existing subscribers change their plan instead of buying a second subscription.
    const currentLicenseId = String(userDoc.data.freemiusLicenseId || '').trim();
    if (currentLicenseId) {
        const license = await apiRequestOrNull(`/licenses/${toNumericId(currentLicenseId)}.json`);
        if (license && isLicenseActive(license) && isUsableEnvironment(license)) {
            const link = await apiRequest(`/licenses/${currentLicenseId}/checkout/link.json`, {
                method: 'POST',
                body: {
                    plan_id: getConfig().planIds[product.planCode],
                    billing_cycle: product.billingCycle === 'yearly' ? 'annual' : 'monthly'
                }
            });
            if (!link || !link.url) throw new Error('The plan change link could not be created. Please try again.');
            return { redirectUrl: link.url, isUpgrade: true };
        }
    }

    return { redirectUrl: buildCheckoutUrl(product, userEmail), isUpgrade: false };
}

function getPlanCodeForId(planId) {
    const match = Object.entries(getConfig().planIds).find(([, id]) => id === String(planId || ''));
    return match ? match[0] : '';
}

async function removeAccess(userEmail, licenseId, status, endsAt) {
    let changed = false;
    const userRecord = await updateUserByEmail(userEmail, currentUser => {
        // An old license ending must not switch off a newer one, or a plan bought elsewhere.
        if (String(currentUser.freemiusLicenseId || '') !== String(licenseId)) {
            return { updatedAt: new Date().toISOString() };
        }
        changed = true;
        return {
            currentPlan: 'Individual',
            planCode: 'individual',
            planPaid: false,
            planStatus: status,
            planEndsAt: endsAt || new Date().toISOString(),
            dashboardAccess: false,
            fullAccess: false,
            allTemplatesAccess: false,
            templateLimit: 0,
            templateAccessSource: '',
            updatedAt: new Date().toISOString()
        };
    });

    if (changed) {
        await recordTemplateEntitlement({
            userEmail,
            scope: 'all_templates',
            provider: 'freemius',
            providerReferenceId: String(licenseId),
            active: false,
            endsAt: endsAt || new Date().toISOString()
        });
    }
    return { userRecord, changed };
}

async function removeAccessForDeletedLicense(licenseId) {
    const users = await queryCollectionDocuments('users', {
        fieldPath: 'freemiusLicenseId',
        value: String(licenseId),
        limit: 5
    });
    for (const user of users) {
        await removeAccess(user.data.email, licenseId, 'canceled', '');
    }
    return { status: 'removed', active: false, licenseId: String(licenseId) };
}

/**
 * Makes the Nexlance user match one Freemius license. Safe to repeat.
 * expectedEmail limits the call to the signed-in buyer's own license.
 */
async function syncLicense(rawLicenseId, { expectedEmail = '' } = {}) {
    const licenseId = toNumericId(rawLicenseId);
    const license = await apiRequestOrNull(`/licenses/${licenseId}.json`);
    if (!license) {
        if (expectedEmail) throw new Error('This purchase could not be found.');
        return removeAccessForDeletedLicense(licenseId);
    }
    if (!isUsableEnvironment(license)) return { status: 'ignored_sandbox', active: false, licenseId };

    const planCode = getPlanCodeForId(license.plan_id);
    if (!planCode) return { status: 'ignored_unknown_plan', active: false, licenseId };
    if (!license.user_id) return { status: 'ignored_no_user', active: false, licenseId };

    const buyer = await apiRequest(`/users/${toNumericId(license.user_id)}.json`);
    const userEmail = String(buyer.email || '').trim().toLowerCase();
    if (!userEmail) throw new Error('Freemius did not return the buyer email.');
    if (expectedEmail && expectedEmail !== userEmail) {
        const error = new Error('This purchase belongs to a different account.');
        error.statusCode = 403;
        throw error;
    }

    const subscription = await apiRequestOrNull(`/licenses/${licenseId}/subscription.json`);
    const billingCycle = Number(subscription && subscription.billing_cycle) === 12 ? 'yearly' : 'monthly';
    const product = getProductByCode(`${planCode}_${billingCycle}`);
    const active = isLicenseActive(license);
    const endsAt = toIso(license.expiration);
    const subscriptionId = String((subscription && subscription.id) || '');
    const purchase = {
        provider: 'freemius',
        providerPaymentId: `license_${licenseId}`,
        providerSessionId: '',
        providerSubscriptionId: subscriptionId || `license_${licenseId}`,
        providerCustomerId: String(license.user_id),
        productCode: product.productCode,
        product,
        planCode,
        billingType: product.billingType,
        billingCycle,
        userEmail,
        userName: [buyer.first, buyer.last].filter(Boolean).join(' '),
        templateId: '',
        amount: product.price / 100,
        currency: String(product.currency).toUpperCase(),
        status: active ? 'active' : 'expired',
        startedAt: toIso(license.created) || new Date().toISOString(),
        endsAt,
        metadata: { licenseId, sandbox: Number(license.environment || 0) === SANDBOX_ENVIRONMENT }
    };

    const userDoc = await findUserDocumentByEmail(userEmail);
    if (!userDoc) {
        // Paid through a bare link without a Nexlance account: keep a record for support.
        await upsertPaymentRecord({ ...purchase, paymentId: `freemius_${licenseId}`, status: 'paid_no_account' });
        console.error('[Freemius] Purchase has no matching Nexlance account.', { licenseId });
        return { status: 'no_account', active: false, licenseId };
    }

    if (!active) {
        await removeAccess(userEmail, licenseId, license.is_cancelled ? 'canceled' : 'expired', endsAt);
        return { status: 'inactive', active: false, licenseId, purchase };
    }

    const { fulfillPurchase } = require('./payments');
    await updateUserByEmail(userEmail, { freemiusLicenseId: licenseId });
    const result = await fulfillPurchase(purchase);
    return { status: 'active', active: true, licenseId, purchase, result };
}

function matchesSignature(rawBody, signature, secretKey) {
    if (!secretKey) return false;
    const actual = Buffer.from(signature);
    const expected = Buffer.from(crypto.createHmac('sha256', secretKey).update(rawBody).digest('hex'));
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// Each Freemius product signs with its own secret, so the signature also says which product sent it.
function verifyWebhookSignature(rawBody, signatureHeader) {
    const signature = String(Array.isArray(signatureHeader) ? signatureHeader[0] : signatureHeader || '').trim();
    if (matchesSignature(rawBody, signature, getConfig().secretKey)) return 'plans';
    if (matchesSignature(rawBody, signature, getTemplatesConfig().secretKey)) return 'templates';
    const error = new Error('Invalid Freemius webhook signature.');
    error.statusCode = 401;
    throw error;
}

function getEventLicenseId(event) {
    const license = event && event.objects && event.objects.license;
    return String((license && license.id) || (event && event.data && event.data.license_id) || '').trim();
}

async function handleFreemiusWebhookEvent(event, source = 'plans') {
    const type = String((event && event.type) || '');
    if (!type.startsWith('license.')) return { status: 'ignored_event' };
    const licenseId = getEventLicenseId(event);
    if (!licenseId) return { status: 'ignored_no_license' };

    let outcome;
    if (source === 'templates') {
        outcome = await require('./template-packs').syncTemplatePack(licenseId);
    } else {
        outcome = type === 'license.deleted'
            ? await removeAccessForDeletedLicense(toNumericId(licenseId))
            : await syncLicense(licenseId);
    }

    await upsertWebhookEvent({
        provider: 'freemius',
        eventId: String(event.id || `${type}_${licenseId}`),
        eventType: type,
        processed: true,
        metadata: { licenseId, outcome: outcome.status }
    });
    return outcome;
}

module.exports = {
    apiRequest,
    apiRequestOrNull,
    buildCheckoutUrl,
    createFreemiusCheckout,
    getConfig,
    getTemplatesConfig,
    handleFreemiusWebhookEvent,
    isFreemiusConfigured,
    isFreemiusProduct,
    isLicenseActive,
    isUsableEnvironment,
    syncLicense,
    toIso,
    toNumericId,
    verifyWebhookSignature
};
