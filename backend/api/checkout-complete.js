const { completeFreemiusCheckout, completeTemplatePackCheckout } = require('../services/payments');
const { getBearerToken, verifyFirebaseIdToken } = require('../services/dashboard-auth');

function normalizeBody(body) {
    if (!body) return {};
    if (typeof body === 'string') {
        try {
            return JSON.parse(body);
        } catch (error) {
            throw new Error('Invalid JSON body.');
        }
    }
    return body;
}

module.exports = async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    res.setHeader('Access-Control-Allow-Methods', 'POST,OPTIONS');

    if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
    }

    if (req.method !== 'POST') {
        res.status(405).json({ error: 'Method not allowed' });
        return;
    }

    try {
        const body = normalizeBody(req.body);
        const authUser = await verifyFirebaseIdToken(getBearerToken(req));
        const complete = body.provider === 'freemius_templates' ? completeTemplatePackCheckout : completeFreemiusCheckout;
        const payload = await complete({
            licenseId: body.licenseId,
            userEmail: authUser.email
        });
        res.status(200).json(payload);
    } catch (error) {
        res.status(error.statusCode || 400).json({ error: error.message || 'Checkout could not be verified.' });
    }
};
