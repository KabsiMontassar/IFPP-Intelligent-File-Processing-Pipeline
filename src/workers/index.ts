import {
  metadataQueue,
  thumbnailQueue,
  videoQueue,
} from '../services/QueueService';
import { MetadataProcessor } from '../services/MetadataProcessor';
import { ImageProcessor } from '../services/ImageProcessor';
import { VideoProcessor } from '../services/VideoProcessor';
import { FileModel } from '../models/FileModel';
import { minioService } from '../services/MinIOService';
import { config } from '../config';
import { logger } from '../utils/logger';
import fs from 'fs';
import path from 'path';
import os from 'os';

// Create temp directory for processing
const tempDir = path.join(os.tmpdir(), 'fileflow-processing');
if (!fs.existsSync(tempDir)) {
  fs.mkdirSync(tempDir, { recursive: true });
}

// Initialize processors
const metadataProcessor = new MetadataProcessor();
const imageProcessor = new ImageProcessor();
const videoProcessor = new VideoProcessor();

// Metadata extraction worker
metadataQueue.process('extract-metadata', config.queue.concurrency, async (job) => {
  const { fileId, filePath, mimeType } = job.data;
  
  logger.info('Processing metadata extraction job', { fileId, filePath, mimeType });

  const tempFilePath = path.join(tempDir, `${fileId}-${Date.now()}`);
  try {
    // Update file status
    await FileModel.updateStatus(fileId, 'processing', {
      processingStartedAt: new Date(),
    });

    // Download file to temp location
    const fileBuffer = await minioService.downloadFile(config.buckets.uploads, filePath);
    fs.writeFileSync(tempFilePath, fileBuffer);

    // Extract metadata
    const metadata = await metadataProcessor.extractMetadata(tempFilePath);
    
    // Extract text content if it's a document
    let extractedText = '';
    if (!/^(image|video|audio)\//.test(mimeType)) {
      extractedText = await metadataProcessor.extractText(tempFilePath);
    }

    await FileModel.saveMetadata(fileId, metadata, extractedText);

    // Update file status
    await FileModel.updateStatus(fileId, 'processed', {
      processingCompletedAt: new Date(),
    });

    logger.info('Metadata extraction completed', {
      fileId,
      metadataKeys: Object.keys(metadata),
      textLength: extractedText.length,
    });

    return { metadata, extractedText };
  } catch (error) {
    logger.error('Metadata extraction failed', error, { fileId, filePath });
    
    // Update file status to failed
    await FileModel.updateStatus(fileId, 'failed');
    
    throw error;
  } finally {
    fs.rmSync(tempFilePath, { force: true });
  }
});

// Thumbnail generation worker
thumbnailQueue.process('generate-thumbnails', config.queue.concurrency, async (job) => {
  const { fileId, filePath, sizes, format, quality } = job.data;
  
  logger.info('Processing thumbnail generation job', { fileId, filePath, sizes });

  const tempFilePath = path.join(tempDir, `${fileId}-${Date.now()}`);
  try {
    // Download image to temp location
    const fileBuffer = await minioService.downloadFile(config.buckets.uploads, filePath);
    fs.writeFileSync(tempFilePath, fileBuffer);

    // Generate thumbnails
    const thumbnails = await imageProcessor.generateThumbnails(tempFilePath, sizes);
    
    // Extract EXIF data
    const exifData = await imageProcessor.extractExifData(tempFilePath);

    // Upload thumbnails to MinIO
    const uploadedThumbnails = [];
    for (const thumbnail of thumbnails) {
      const thumbnailKey = `thumbnails/${fileId}/${thumbnail.filename}`;
      await minioService.uploadFile(
        config.buckets.thumbnails,
        thumbnailKey,
        thumbnail.buffer,
        {
          'Content-Type': `image/${format}`,
          'Thumbnail-Size': thumbnail.size.toString(),
          'Original-File-ID': fileId,
        }
      );
      
      await FileModel.saveProcessedFile(fileId, {
        variant: `${thumbnail.size}px`,
        filename: thumbnail.filename,
        mimeType: `image/${format}`,
        sizeBytes: thumbnail.buffer.length,
        bucket: config.buckets.thumbnails,
        objectKey: thumbnailKey,
      });

      uploadedThumbnails.push({
        size: thumbnail.size,
        filename: thumbnail.filename,
        objectKey: thumbnailKey,
      });
    }

    await FileModel.saveImageMetadata(fileId, await imageProcessor.getImageInfo(tempFilePath), exifData);

    logger.info('Thumbnail generation completed', {
      fileId,
      thumbnailCount: thumbnails.length,
      sizes,
    });

    return { thumbnails: uploadedThumbnails, exifData };
  } catch (error) {
    logger.error('Thumbnail generation failed', error, { fileId, filePath });
    throw error;
  } finally {
    fs.rmSync(tempFilePath, { force: true });
  }
});

// Video processing worker
videoQueue.process('process-video', config.queue.concurrency, async (job) => {
  const { fileId, filePath, thumbnailTime } = job.data;
  
  logger.info('Processing video job', { fileId, filePath, thumbnailTime });

  const tempFilePath = path.join(tempDir, `${fileId}-${Date.now()}`);
  try {
    // Download video to temp location
    const fileBuffer = await minioService.downloadFile(config.buckets.uploads, filePath);
    fs.writeFileSync(tempFilePath, fileBuffer);

    // Extract video metadata
    const metadata = await videoProcessor.extractMetadata(tempFilePath);
    await FileModel.saveVideoMetadata(fileId, metadata);

    // Generate video thumbnail, from the first image if the video ends too soon
    const seconds = thumbnailTime.split(':').reduce((total: number, part: string) => total * 60 + Number(part), 0);
    const thumbnailBuffer = await videoProcessor.extractThumbnail(tempFilePath, metadata.duration > seconds ? thumbnailTime : '0');
    
    // Upload thumbnail to MinIO
    const thumbnailKey = `thumbnails/${fileId}/video-thumbnail.png`;
    await minioService.uploadFile(
      config.buckets.thumbnails,
      thumbnailKey,
      thumbnailBuffer,
      {
        'Content-Type': 'image/png',
        'Thumbnail-Type': 'video',
        'Original-File-ID': fileId,
      }
    );

    await FileModel.saveProcessedFile(fileId, {
      variant: 'video-still',
      filename: 'video-thumbnail.png',
      mimeType: 'image/png',
      sizeBytes: thumbnailBuffer.length,
      bucket: config.buckets.thumbnails,
      objectKey: thumbnailKey,
    });

    logger.info('Video processing completed', {
      fileId,
      metadata: Object.keys(metadata),
      thumbnailGenerated: true,
    });

    return { metadata, thumbnailKey };
  } catch (error) {
    logger.error('Video processing failed', error, { fileId, filePath });
    throw error;
  } finally {
    fs.rmSync(tempFilePath, { force: true });
  }
});

// Worker startup
async function startWorkers(): Promise<void> {
  logger.info('Starting FileFlow workers', {
    concurrency: config.queue.concurrency,
    tempDir,
  });

  // Graceful shutdown handlers
  process.on('SIGTERM', async () => {
    logger.info('SIGTERM received, shutting down workers gracefully');
    
    await Promise.all([
      metadataQueue.close(),
      thumbnailQueue.close(),
      videoQueue.close(),
    ]);
    
    // Clean up temp directory
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    
    process.exit(0);
  });

  process.on('SIGINT', async () => {
    logger.info('SIGINT received, shutting down workers gracefully');
    
    await Promise.all([
      metadataQueue.close(),
      thumbnailQueue.close(),
      videoQueue.close(),
    ]);
    
    // Clean up temp directory
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
    
    process.exit(0);
  });

  logger.info('Workers started successfully');
}

// Start workers if this file is run directly
if (require.main === module) {
  startWorkers().catch((error) => {
    logger.error('Failed to start workers', error);
    process.exit(1);
  });
}

export { startWorkers };