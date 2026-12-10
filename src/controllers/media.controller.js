import mediaService from '../services/media.service.js';
import { storageService } from '../services/storage/storage.service.js';
import { buildUniqueFilename, sanitizePathSegment } from '../services/storage/storageKeys.js';

export class MediaController {
  async uploadFile(req, res) {
    try {
      if (!req.file) {
        res.status(400).json({ success: false, error: 'No file uploaded' });
        return;
      }

      const storedName = buildUniqueFilename(req.file.originalname);
      const key = req.user?.tenantId
        ? `tenants/${sanitizePathSegment(req.user.tenantId)}/chat/${storedName}`
        : `platform/chat/${storedName}`;

      const stored = await storageService.putObject({
        key,
        buffer: req.file.buffer,
        contentType: req.file.mimetype || 'application/octet-stream',
      });

      const host = req.get('host') || 'localhost:8000';
      const protocol = req.protocol || 'http';
      const baseUrl = `${protocol}://${host}`;

      const uploadedMedia = mediaService.processUpload(req.file, baseUrl, stored.storageKey);

      res.status(200).json({
        success: true,
        data: uploadedMedia,
      });
    } catch (err) {
      res.status(500).json({ success: false, error: err.message || 'Upload processing failed' });
    }
  }
}

export default new MediaController();
