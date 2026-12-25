import fs from 'fs';
import { MetadataExtractor } from '../types';
import { config } from '../config';
import { logger } from '../utils/logger';

export class MetadataProcessor implements MetadataExtractor {
  private tikaServerUrl: string;

  constructor() {
    this.tikaServerUrl = config.tika.serverUrl;
  }

  // If Tika is down this fails, and the job is tried again. A file Tika cannot read simply has no details.
  async extractMetadata(filePath: string): Promise<Record<string, any>> {
    const response = await this.askTika('/meta', filePath, 'application/json');
    const metadata = response.ok ? await response.json() as Record<string, any> : {};
    logger.info('Metadata extracted', { filePath, metadataKeys: Object.keys(metadata) });
    return metadata;
  }

  async extractText(filePath: string): Promise<string> {
    const response = await this.askTika('/tika', filePath, 'text/plain');
    const text = response.ok ? (await response.text()).trim() : '';
    logger.info('Text extracted', { filePath, textLength: text.length });
    return text;
  }

  private async askTika(path: string, filePath: string, accept: string): Promise<Response> {
    const response = await fetch(this.tikaServerUrl + path, {
      method: 'PUT',
      headers: { Accept: accept },
      body: fs.readFileSync(filePath),
    });
    if (response.status >= 500) {
      throw new Error(`Tika answered ${response.status}`);
    }
    return response;
  }
}
