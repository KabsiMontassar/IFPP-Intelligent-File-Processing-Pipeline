import express from 'express';
import multer from 'multer';
import { Request, Response } from 'express';
import { v4 as uuidv4, validate as uuidValidate } from 'uuid';
import crypto from 'crypto';
import path from 'path';
import { asyncHandler } from '../middleware/errorHandler';
import { FileModel } from '../models/FileModel';
import { minioService } from '../services/MinIOService';
import { queueService } from '../services/QueueService';
import { config } from '../config';
import { FileStatus, ValidationError, NotFoundError } from '../types';
import { logger } from '../utils/logger';
import { mimeTypeOf } from '../utils/metadata';

const router = express.Router();
const SORT_COLUMNS = ['created_at', 'original_name', 'size_bytes'];
const STATUSES = ['uploading', 'uploaded', 'processing', 'processed', 'failed'];

const readDate = (name: string, value: unknown): Date | undefined => {
  if (!value) return undefined;
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) throw new ValidationError(`${name} is not a date`);
  return date;
};

// An id that is not a UUID cannot exist, and PostgreSQL would refuse the query
router.param('id', (req, res, next, id) => {
  next(uuidValidate(id) ? undefined : new NotFoundError('File not found'));
});

// Configure multer for file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  defParamCharset: 'utf8', // Without it, the accents in file names are garbled
  limits: {
    fileSize: config.files.maxSize,
    files: 10, // Maximum 10 files per request
  },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase().substring(1);
    if (config.files.allowedTypes.includes(ext)) {
      cb(null, true);
    } else {
      cb(new ValidationError(`File type .${ext} is not allowed`));
    }
  },
} as multer.Options); // @types/multer does not know defParamCharset yet

// POST /upload - Upload files
router.post('/upload', upload.array('files'), asyncHandler(async (req: Request, res: Response) => {
  const files = req.files as Express.Multer.File[];
  
  if (!files || files.length === 0) {
    throw new ValidationError('No files provided');
  }

  const uploadedFiles = [];

  for (const file of files) {
    const mimeType = mimeTypeOf(file.originalname);

    // Generate unique filename
    const fileId = uuidv4();
    const fileExtension = path.extname(file.originalname);
    const filename = `${fileId}${fileExtension}`;
    
    // Calculate file hash
    const hash = crypto.createHash('sha256').update(file.buffer).digest('hex');
    
    // Check for duplicate files
    const existingFile = await FileModel.findByHash(hash);
    if (existingFile) {
      uploadedFiles.push({
        id: existingFile.id,
        originalName: file.originalname,
        filename: existingFile.filename,
        size: existingFile.sizeBytes,
        mimeType: existingFile.mimeType,
        isDuplicate: true,
      });
      continue;
    }

    // Upload to MinIO
    const objectKey = `uploads/${filename}`;
    await minioService.uploadFile(
      config.buckets.uploads,
      objectKey,
      file.buffer,
      {
        'Content-Type': mimeType,
        'File-Hash': hash,
      }
    );

    // Save file record to database
    const fileRecord = await FileModel.create({
      originalName: file.originalname,
      filename,
      mimeType,
      sizeBytes: file.size,
      hashSha256: hash,
      bucket: config.buckets.uploads,
      objectKey,
      status: 'uploaded',
      uploadStartedAt: new Date(),
      uploadCompletedAt: new Date(),
    });

    // Queue processing jobs
    await queueService.addMetadataExtractionJob({
      fileId: fileRecord.id,
      filePath: objectKey,
      mimeType,
    });

    if (mimeType.startsWith('image/')) {
      await queueService.addThumbnailGenerationJob({
        fileId: fileRecord.id,
        filePath: objectKey,
        sizes: config.thumbnails.sizes,
        format: config.thumbnails.format,
        quality: config.thumbnails.quality,
      });
    }

    if (mimeType.startsWith('video/')) {
      await queueService.addVideoProcessingJob({
        fileId: fileRecord.id,
        filePath: objectKey,
        thumbnailTime: config.video.thumbnailTime,
      });
    }

    uploadedFiles.push({
      id: fileRecord.id,
      originalName: file.originalname,
      filename,
      size: file.size,
      mimeType,
      isDuplicate: false,
    });

    logger.info('File uploaded successfully', {
      fileId: fileRecord.id,
      filename: file.originalname,
      size: file.size,
      mimeType,
    });
  }

  res.status(201).json({
    message: 'Files uploaded successfully',
    files: uploadedFiles,
  });
}));

// GET /search - Search files. Before /:id, which would take "search" for an id
router.get('/search', asyncHandler(async (req: Request, res: Response) => {
  const {
    q,
    mimeType,
    status,
    dateFrom,
    dateTo,
    limit = 20,
    offset = 0,
    sortBy = 'created_at',
    sortOrder = 'desc',
  } = req.query;

  if (status && !STATUSES.includes(status as string)) {
    throw new ValidationError(`status must be one of: ${STATUSES.join(', ')}`);
  }

  const searchParams = {
    query: q as string,
    mimeType: mimeType as string,
    status: status as FileStatus | undefined,
    dateFrom: readDate('dateFrom', dateFrom),
    dateTo: readDate('dateTo', dateTo),
    limit: Math.min(Math.max(parseInt(limit as string, 10) || 20, 1), 100),
    offset: Math.max(parseInt(offset as string, 10) || 0, 0),
    sortBy: SORT_COLUMNS.includes(sortBy as string) ? sortBy as string : 'created_at',
    sortOrder: sortOrder === 'asc' ? 'asc' as const : 'desc' as const,
  };

  const result = await FileModel.search(searchParams);

  res.json({
    files: result.files,
    total: result.total,
    limit: searchParams.limit,
    offset: searchParams.offset,
  });
}));

// GET /files/:id - Get file information
router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  
  if (!id) {
    throw new ValidationError('File ID is required');
  }
  
  const file = await FileModel.findById(id);
  if (!file) {
    throw new NotFoundError('File not found');
  }

  const { processedFiles, ...details } = await FileModel.findDetails(id);
  res.json({
    file,
    ...details,
    processedFiles: await Promise.all(processedFiles.map(async (processed) => ({
      ...processed,
      url: await minioService.generatePresignedUrl(processed.bucket, processed.objectKey),
    }))),
  });
}));

// GET /files/:id/download - Download file
router.get('/:id/download', asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  
  if (!id) {
    throw new ValidationError('File ID is required');
  }
  
  const file = await FileModel.findById(id);
  if (!file) {
    throw new NotFoundError('File not found');
  }

  // Generate presigned URL for direct download from MinIO
  const downloadUrl = await minioService.generatePresignedUrl(
    file.bucket,
    file.objectKey,
    3600 // 1 hour expiry
  );

  res.json({
    downloadUrl,
    filename: file.originalName,
    mimeType: file.mimeType,
    size: file.sizeBytes,
  });
}));

// GET /files/:id/stream - Stream file content
router.get('/:id/stream', asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  
  if (!id) {
    throw new ValidationError('File ID is required');
  }
  
  const file = await FileModel.findById(id);
  if (!file) {
    throw new NotFoundError('File not found');
  }

  // Set response headers
  res.setHeader('Content-Type', file.mimeType);
  res.setHeader('Content-Length', file.sizeBytes);
  res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(file.originalName)}`);

  // Stream file from MinIO
  const stream = await minioService.getFileStream(file.bucket, file.objectKey);
  stream.pipe(res);
}));

// DELETE /files/:id - Delete file
router.delete('/:id', asyncHandler(async (req: Request, res: Response) => {
  const { id } = req.params;
  
  if (!id) {
    throw new ValidationError('File ID is required');
  }
  
  const file = await FileModel.findById(id);
  if (!file) {
    throw new NotFoundError('File not found');
  }

  // Delete the file and its previews from MinIO
  const { processedFiles } = await FileModel.findDetails(id);
  for (const { bucket, objectKey } of [file, ...processedFiles]) {
    await minioService.deleteFile(bucket, objectKey);
  }

  // Keep the record, marked as deleted, without what was read in the file
  await FileModel.delete(id);

  logger.info('File deleted successfully', {
    fileId: id,
    filename: file.originalName,
  });

  res.json({
    message: 'File deleted successfully',
    fileId: id,
  });
}));

export { router as fileRoutes };