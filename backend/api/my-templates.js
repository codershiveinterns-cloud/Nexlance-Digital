const { getBearerToken, verifyFirebaseIdToken } = require('../services/dashboard-auth');
const { chooseTemplate, downloadTemplate, getMyTemplates } = require('../services/template-packs');

module.exports = async function handler(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    if (req.method !== 'GET' && req.method !== 'POST') {
        res.status(405).json({ error: 'Method not allowed' });
        return;
    }

    try {
        const { email } = await verifyFirebaseIdToken(getBearerToken(req));
        if (req.method === 'GET') {
            res.status(200).json(await getMyTemplates(email));
            return;
        }

        const body = (typeof req.body === 'string' ? JSON.parse(req.body || '{}') : req.body) || {};
        const templateId = String(body.templateId || '').trim().toLowerCase();
        if (body.action === 'choose') {
            res.status(200).json(await chooseTemplate(email, templateId));
            return;
        }
        if (body.action === 'download') {
            const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').trim();
            const bundle = await downloadTemplate(email, templateId, host ? `https://${host}` : '');
            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Content-Disposition', `attachment; filename="${bundle.fileName}"`);
            res.status(200).end(bundle.buffer);
            return;
        }
        res.status(400).json({ error: 'Unknown action.' });
    } catch (error) {
        res.status(error.statusCode || 400).json({ error: error.statusCode === 401
            ? 'Please log in again to continue.'
            : error.message || 'Your templates could not be loaded.' });
    }
};
