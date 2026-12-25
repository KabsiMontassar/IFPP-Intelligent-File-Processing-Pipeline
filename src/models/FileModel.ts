import { db } from './database';
import { FileRecord, FileStatus } from '../types';
import { toJson, toMetadataRow } from '../utils/metadata';

export class FileModel {
  private static tableName = 'files';

  static async create(fileData: Omit<FileRecord, 'id' | 'createdAt' | 'updatedAt'>): Promise<FileRecord> {
    const [file] = await db(this.tableName)
      .insert({
        original_name: fileData.originalName,
        filename: fileData.filename,
        mime_type: fileData.mimeType,
        size_bytes: fileData.sizeBytes,
        hash_sha256: fileData.hashSha256,
        bucket: fileData.bucket,
        object_key: fileData.objectKey,
        status: fileData.status,
        upload_started_at: fileData.uploadStartedAt,
        upload_completed_at: fileData.uploadCompletedAt,
        processing_started_at: fileData.processingStartedAt,
        processing_completed_at: fileData.processingCompletedAt,
        deleted_at: fileData.deletedAt,
      })
      .returning('*');

    return this.mapFromDatabase(file);
  }

  static async findById(id: string): Promise<FileRecord | null> {
    const file = await db(this.tableName)
      .where({ id })
      .whereNull('deleted_at')
      .first();

    return file ? this.mapFromDatabase(file) : null;
  }

  static async findByFilename(filename: string): Promise<FileRecord | null> {
    const file = await db(this.tableName)
      .where({ filename })
      .whereNull('deleted_at')
      .first();

    return file ? this.mapFromDatabase(file) : null;
  }

  static async findByHash(hash: string): Promise<FileRecord | null> {
    const file = await db(this.tableName)
      .where({ hash_sha256: hash })
      .whereNull('deleted_at')
      .first();

    return file ? this.mapFromDatabase(file) : null;
  }

  static async updateStatus(id: string, status: FileStatus, timestamps?: {
    uploadCompletedAt?: Date;
    processingStartedAt?: Date;
    processingCompletedAt?: Date;
  }): Promise<FileRecord | null> {
    const updateData: any = { status };

    if (timestamps?.uploadCompletedAt) {
      updateData.upload_completed_at = timestamps.uploadCompletedAt;
    }
    if (timestamps?.processingStartedAt) {
      updateData.processing_started_at = timestamps.processingStartedAt;
    }
    if (timestamps?.processingCompletedAt) {
      updateData.processing_completed_at = timestamps.processingCompletedAt;
    }

    const [file] = await db(this.tableName)
      .where({ id })
      .update(updateData)
      .returning('*');

    return file ? this.mapFromDatabase(file) : null;
  }

  static async search(params: {
    query?: string;
    mimeType?: string;
    status?: FileStatus;
    dateFrom?: Date;
    dateTo?: Date;
    limit?: number;
    offset?: number;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
  }): Promise<{ files: FileRecord[]; total: number }> {
    let queryBuilder = db(this.tableName).whereNull('deleted_at');

    // Text search
    if (params.query) {
      queryBuilder = queryBuilder.where(function() {
        this.where('original_name', 'ilike', `%${params.query}%`)
          .orWhereIn('id', db('file_metadata').select('file_id')
            .where('title', 'ilike', `%${params.query}%`)
            .orWhere('extracted_text', 'ilike', `%${params.query}%`));
      });
    }

    // MIME type filter
    if (params.mimeType) {
      queryBuilder = queryBuilder.where('mime_type', 'like', `${params.mimeType}%`);
    }

    // Status filter
    if (params.status) {
      queryBuilder = queryBuilder.where('status', params.status);
    }

    // Date range filter
    if (params.dateFrom) {
      queryBuilder = queryBuilder.where('created_at', '>=', params.dateFrom);
    }
    if (params.dateTo) {
      queryBuilder = queryBuilder.where('created_at', '<=', params.dateTo);
    }

    // Get total count
    const totalQuery = queryBuilder.clone();
    const [countResult] = await totalQuery.count('* as count');
    const total = Number(countResult?.count) || 0;

    // Apply sorting
    const sortBy = params.sortBy || 'created_at';
    const sortOrder = params.sortOrder || 'desc';
    queryBuilder = queryBuilder.orderBy(sortBy, sortOrder);

    // Apply pagination
    if (params.limit) {
      queryBuilder = queryBuilder.limit(params.limit);
    }
    if (params.offset) {
      queryBuilder = queryBuilder.offset(params.offset);
    }

    const files = await queryBuilder;

    return {
      files: files.map((file: any) => this.mapFromDatabase(file)),
      total,
    };
  }

  /** Keeps the record, without what was read in the file. */
  static async delete(id: string): Promise<boolean> {
    return db.transaction(async (trx) => {
      await trx('processed_files').where({ original_file_id: id }).del();
      for (const table of ['file_metadata', 'image_metadata', 'video_metadata']) {
        await trx(table).where({ file_id: id }).del();
      }
      const result = await trx(this.tableName).where({ id }).update({ deleted_at: new Date() });
      return result > 0;
    });
  }

  static async findAll(params: {
    limit?: number;
    offset?: number;
    status?: FileStatus;
  } = {}): Promise<FileRecord[]> {
    let queryBuilder = db(this.tableName).whereNull('deleted_at');

    if (params.status) {
      queryBuilder = queryBuilder.where('status', params.status);
    }

    queryBuilder = queryBuilder.orderBy('created_at', 'desc');

    if (params.limit) {
      queryBuilder = queryBuilder.limit(params.limit);
    }
    if (params.offset) {
      queryBuilder = queryBuilder.offset(params.offset);
    }

    const files = await queryBuilder;
    return files.map((file: any) => this.mapFromDatabase(file));
  }

  // A retried job replaces its own earlier result
  private static async saveDetails(table: string, row: Record<string, any>): Promise<void> {
    await db(table).insert(row).onConflict('file_id').merge();
  }

  static async saveMetadata(fileId: string, metadata: Record<string, any>, text: string): Promise<void> {
    await this.saveDetails('file_metadata', { file_id: fileId, ...toMetadataRow(metadata, text) });
  }

  static async saveImageMetadata(fileId: string, info: Record<string, any>, exif: Record<string, any>): Promise<void> {
    await this.saveDetails('image_metadata', {
      file_id: fileId,
      width: info.width,
      height: info.height,
      color_space: info.colorSpace,
      camera_make: exif.Make,
      camera_model: exif.Model,
      lens_model: exif.LensModel,
      focal_length: exif.FocalLength,
      aperture: exif.FNumber,
      iso: exif.ISO,
      taken_at: exif.DateTimeOriginal,
      exif_json: toJson(exif),
    });
  }

  static async saveVideoMetadata(fileId: string, metadata: Record<string, any>): Promise<void> {
    const { video, audio } = metadata;
    await this.saveDetails('video_metadata', {
      file_id: fileId,
      duration_seconds: metadata.duration,
      width: video?.width,
      height: video?.height,
      frame_rate: video?.frameRate,
      bit_rate: metadata.bitRate,
      codec: video?.codec,
      container_format: metadata.format,
      audio_codec: audio?.codec,
      audio_sample_rate: audio?.sampleRate,
      audio_channels: audio?.channels,
      has_video: !!video,
      has_audio: !!audio,
    });
  }

  static async saveProcessedFile(fileId: string, processed: {
    variant: string; filename: string; mimeType: string; sizeBytes: number; bucket: string; objectKey: string;
  }): Promise<void> {
    await db('processed_files').insert({
      original_file_id: fileId,
      process_type: 'thumbnail',
      variant: processed.variant,
      filename: processed.filename,
      mime_type: processed.mimeType,
      size_bytes: processed.sizeBytes,
      bucket: processed.bucket,
      object_key: processed.objectKey,
    }).onConflict(['original_file_id', 'process_type', 'variant']).merge();
  }

  static async findDetails(fileId: string) {
    const [metadata, image, video, processedFiles] = await Promise.all([
      db('file_metadata').where({ file_id: fileId }).first(
        'content_type as contentType', 'language', 'title', 'author', 'description',
        'page_count as pageCount', 'word_count as wordCount', 'extracted_text as extractedText',
      ),
      db('image_metadata').where({ file_id: fileId }).first(
        'width', 'height', 'camera_make as cameraMake', 'camera_model as cameraModel', 'taken_at as takenAt',
      ),
      db('video_metadata').where({ file_id: fileId }).first(
        'duration_seconds as durationSeconds', 'width', 'height', 'codec', 'audio_codec as audioCodec',
      ),
      db('processed_files').where({ original_file_id: fileId }).orderBy('created_at').select(
        'variant', 'mime_type as mimeType', 'bucket', 'object_key as objectKey',
      ) as Promise<{ variant: string; mimeType: string; bucket: string; objectKey: string }[]>,
    ]);
    return { metadata: metadata ?? null, image: image ?? null, video: video ?? null, processedFiles };
  }

  private static mapFromDatabase(dbRecord: any): FileRecord {
    return {
      id: dbRecord.id,
      originalName: dbRecord.original_name,
      filename: dbRecord.filename,
      mimeType: dbRecord.mime_type,
      sizeBytes: parseInt(dbRecord.size_bytes, 10),
      hashSha256: dbRecord.hash_sha256,
      bucket: dbRecord.bucket,
      objectKey: dbRecord.object_key,
      status: dbRecord.status,
      uploadStartedAt: new Date(dbRecord.upload_started_at),
      uploadCompletedAt: dbRecord.upload_completed_at ? new Date(dbRecord.upload_completed_at) : undefined,
      processingStartedAt: dbRecord.processing_started_at ? new Date(dbRecord.processing_started_at) : undefined,
      processingCompletedAt: dbRecord.processing_completed_at ? new Date(dbRecord.processing_completed_at) : undefined,
      createdAt: new Date(dbRecord.created_at),
      updatedAt: new Date(dbRecord.updated_at),
      deletedAt: dbRecord.deleted_at ? new Date(dbRecord.deleted_at) : undefined,
    };
  }
}