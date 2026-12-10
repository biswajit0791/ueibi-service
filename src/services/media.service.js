export class MediaService {
  getMediaType(mimetype) {
    if (mimetype.startsWith('image/')) return 'image';
    if (mimetype.startsWith('video/')) return 'video';
    return 'file';
  }

  processUpload(file, baseUrl, storageKey = null) {
    const mediaType = this.getMediaType(file.mimetype);
    const mediaUrl = storageKey
      ? `${baseUrl}/api/uploads/${storageKey}`
      : `${baseUrl}/uploads/${file.filename}`;

    return {
      mediaUrl,
      mediaType,
      fileName: file.originalname,
      fileSize: file.size,
      ...(storageKey ? { storageKey } : {}),
    };
  }
}

export default new MediaService();
