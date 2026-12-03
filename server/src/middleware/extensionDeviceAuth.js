// Authenticates a Call Intelligence extension request by its persistent
// device bearer token (lib/extensionDeviceAuth.js) instead of a session
// cookie — the extension's background/offscreen execution context has no
// access to the webapp's session cookie at all (a different origin,
// chrome-extension://<id>). Mirrors middleware/vendorAuth.js's
// prefix+secretHash lookup pattern exactly.
const { prisma } = require('../lib/db');
const { parseDeviceToken, hashSecret } = require('../lib/extensionDeviceAuth');

async function requireExtensionDevice(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const rawToken = authHeader.startsWith('Bearer ') ? authHeader.slice('Bearer '.length) : null;
  const parsed = parseDeviceToken(rawToken);
  if (!parsed) {
    return res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'Missing or malformed Authorization header.' });
  }

  const device = await prisma.extensionDevice.findUnique({
    where: { credentialPrefix: parsed.prefix },
    include: { authorization: true, user: { select: { id: true, agencyId: true, role: true, status: true } } },
  });

  if (!device || hashSecret(parsed.secret) !== device.credentialSecretHash) {
    return res.status(401).json({ success: false, error: 'UNAUTHORIZED', message: 'Invalid device credential.' });
  }
  if (device.status !== 'ACTIVE') {
    return res.status(403).json({ success: false, error: 'DEVICE_NOT_ACTIVE', message: `This device is ${device.status}.` });
  }
  if (!device.user || device.user.status !== 'ACTIVE' || device.user.agencyId !== device.authorization.agencyId) {
    return res.status(403).json({ success: false, error: 'FORBIDDEN', message: "This device's account is no longer eligible." });
  }

  req.device = device;
  req.extensionUser = { id: device.userId, agencyId: device.authorization.agencyId, role: device.user.role };

  prisma.extensionDevice.update({ where: { id: device.id }, data: { lastSeenAt: new Date() } }).catch(() => {});

  next();
}

module.exports = { requireExtensionDevice };
