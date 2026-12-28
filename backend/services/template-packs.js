/**
 * One-time template packs (1, 4 or all 8 templates), sold as a separate Freemius product.
 *
 * Each purchase is one document in `template_packs`, keyed by the Freemius license ID.
 * The buyer picks which templates to keep; a refunded or cancelled purchase stops downloads.
 */
const { getProductByCode, getTemplatePackSize } = require('../../billing-catalog.js');
const {
    findUserDocumentByEmail,
    getCollectionDocument,
    getFirestoreDocRef,
    queryCollectionDocuments,
    runFirestoreTransaction,
    upsertCollectionDocument,
    upsertPaymentRecord
} = require('./firebase-service');
const freemius = require('./freemius');

// Loaded on use: template-access and payments depend on each other.
const getCatalog = () => require('./template-access').TEMPLATE_CATALOG;

const COLLECTION = 'template_packs';

function httpError(message, statusCode) {
    const error = new Error(message);
    error.statusCode = statusCode;
    return error;
}

function isTemplatePackCheckoutReady() {
    return freemius.isFreemiusConfigured(freemius.getTemplatesConfig());
}

async function createTemplatePackCheckout({ product, userEmail }) {
    if (!isTemplatePackCheckoutReady()) {
        throw new Error('Checkout is not available right now. Please try again later.');
    }
    if (!await findUserDocumentByEmail(userEmail)) {
        throw new Error('Create your account first before starting checkout.');
    }
    return freemius.buildCheckoutUrl(product, userEmail, freemius.getTemplatesConfig());
}

/** Makes one pack match its Freemius license. Safe to repeat; never changes the chosen templates. */
async function syncTemplatePack(rawLicenseId, { expectedEmail = '' } = {}) {
    const licenseId = freemius.toNumericId(rawLicenseId);
    const config = freemius.getTemplatesConfig();
    const license = await freemius.apiRequestOrNull(`/licenses/${licenseId}.json`, { config });
    if (!license) {
        if (expectedEmail) throw new Error('This purchase could not be found.');
        if (await getCollectionDocument(COLLECTION, licenseId)) {
            await upsertCollectionDocument(COLLECTION, licenseId, { active: false, updatedAt: new Date().toISOString() });
        }
        return { status: 'removed', active: false, licenseId };
    }
    if (!freemius.isUsableEnvironment(license)) return { status: 'ignored_sandbox', active: false, licenseId };

    const match = Object.entries(config.planIds).find(([, id]) => id === String(license.plan_id || ''));
    if (!match) return { status: 'ignored_unknown_plan', active: false, licenseId };
    if (!license.user_id) return { status: 'ignored_no_user', active: false, licenseId };

    const buyer = await freemius.apiRequest(`/users/${freemius.toNumericId(license.user_id)}.json`, { config });
    const userEmail = String(buyer.email || '').trim().toLowerCase();
    if (!userEmail) throw new Error('Freemius did not return the buyer email.');
    if (expectedEmail && expectedEmail !== userEmail) {
        throw httpError('This purchase belongs to a different account.', 403);
    }

    const product = getProductByCode(match[0]);
    const active = freemius.isLicenseActive(license);
    const purchasedAt = freemius.toIso(license.created) || new Date().toISOString();
    await upsertCollectionDocument(COLLECTION, licenseId, {
        licenseId,
        userEmail,
        productCode: product.productCode,
        packSize: getTemplatePackSize(product.productCode),
        active,
        purchasedAt,
        updatedAt: new Date().toISOString()
    });
    await upsertPaymentRecord({
        paymentId: `freemius_templates_${licenseId}`,
        provider: 'freemius',
        providerPaymentId: `license_${licenseId}`,
        providerCustomerId: String(license.user_id),
        productCode: product.productCode,
        planCode: product.planCode,
        billingType: product.billingType,
        billingCycle: product.billingCycle,
        userEmail,
        userName: [buyer.first, buyer.last].filter(Boolean).join(' '),
        amount: product.price / 100,
        currency: String(product.currency).toUpperCase(),
        status: active ? 'active' : 'canceled',
        createdAt: purchasedAt,
        metadata: { licenseId }
    });
    return { status: active ? 'active' : 'inactive', active, licenseId, productCode: product.productCode, userEmail };
}

async function getActivePacks(userEmail) {
    const docs = await queryCollectionDocuments(COLLECTION, { fieldPath: 'userEmail', value: userEmail, limit: 50 });
    return docs.filter(doc => doc.data.active === true);
}

function chosenIn(pack) {
    return Array.isArray(pack.templateIds) ? pack.templateIds.filter(id => getCatalog()[id]) : [];
}

function summarize(packs) {
    const owned = new Set();
    let remaining = 0;
    packs.forEach(({ data }) => {
        if (data.packSize >= Object.keys(getCatalog()).length) {
            Object.keys(getCatalog()).forEach(id => owned.add(id));
            return;
        }
        chosenIn(data).forEach(id => owned.add(id));
        remaining += Math.max(0, data.packSize - chosenIn(data).length);
    });
    return {
        hasPurchase: packs.length > 0,
        remaining,
        templates: Object.values(getCatalog()).map(({ id, name }) => ({ id, name, owned: owned.has(id) }))
    };
}

async function getMyTemplates(userEmail) {
    return summarize(await getActivePacks(userEmail));
}

async function chooseTemplate(userEmail, templateId) {
    if (!getCatalog()[templateId]) throw httpError('Unknown template selected.', 400);
    const packs = await getActivePacks(userEmail);
    if (summarize(packs).templates.find(item => item.id === templateId).owned) return getMyTemplates(userEmail);

    for (const pack of packs) {
        const ref = getFirestoreDocRef(COLLECTION, pack.id);
        // A transaction, so two clicks at once cannot take more templates than were paid for.
        const added = await runFirestoreTransaction(async transaction => {
            const snapshot = await transaction.get(ref);
            const data = snapshot.data() || {};
            const chosen = chosenIn(data);
            if (data.active !== true) return false;
            if (chosen.includes(templateId)) return true;
            if (chosen.length >= data.packSize) return false;
            transaction.set(ref, { templateIds: chosen.concat(templateId), updatedAt: new Date().toISOString() }, { merge: true });
            return true;
        });
        if (added) return getMyTemplates(userEmail);
    }
    throw httpError('You have used all the templates in your purchase.', 403);
}

async function downloadTemplate(userEmail, templateId, origin) {
    const item = (await getMyTemplates(userEmail)).templates.find(template => template.id === templateId);
    if (!item || !item.owned) throw httpError('This template is not part of your purchase.', 403);
    return require('./template-access').buildTemplateZipBundle(templateId, userEmail, { origin });
}

module.exports = {
    chooseTemplate,
    createTemplatePackCheckout,
    downloadTemplate,
    getMyTemplates,
    isTemplatePackCheckoutReady,
    syncTemplatePack
};
