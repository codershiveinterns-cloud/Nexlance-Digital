const { handleFreemiusWebhookEvent, verifyWebhookSignature } = require('../services/freemius');
const { ensureJsonResponseHelpers } = require('./_utils');

function readRawBody(req) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let size = 0;
        req.on('data', chunk => {
            const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            size += buffer.length;
            if (size > 1e6) {
                reject(new Error('Request body too large.'));
                return;
            }
            chunks.push(buffer);
        });
        req.on('end', () => resolve(Buffer.concat(chunks)));
        req.on('error', reject);
    });
}

module.exports = async function handler(req, res) {
    ensureJsonResponseHelpers(res);
    if (req.method !== 'POST') {
        res.status(405).json({ error: 'Method not allowed' });
        return;
    }

    let event;
    let source;
    try {
        const rawBody = await readRawBody(req);
        source = verifyWebhookSignature(rawBody, req.headers['x-signature']);
        event = JSON.parse(rawBody.toString('utf8'));
    } catch (error) {
        res.status(error.statusCode || 400).json({ error: 'Webhook could not be verified.' });
        return;
    }

    try {
        await handleFreemiusWebhookEvent(event, source);
        res.status(200).json({ received: true });
    } catch (error) {
        // A non-2xx reply tells Freemius the event was not handled.
        console.error('[Freemius] Webhook failed:', error.message);
        res.status(500).json({ error: 'Webhook could not be processed.' });
    }
};
