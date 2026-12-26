import fs from 'node:fs/promises';
import path from 'node:path';
import { MemoryOrderStore } from './memory-store.mjs';

/**
 * Persistent JSON-backed store with atomic writes (tmp + rename)
 * and a serialized write queue to prevent partial or racing writes.
 */
export class FileOrderStore extends MemoryOrderStore {
  constructor(filePath) {
    super();
    this.filePath = filePath;
    this._writeQueue = Promise.resolve();
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      if (raw.trim()) {
        this.importState(JSON.parse(raw));
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }

  async saveOrder(order) {
    const saved = await super.saveOrder(order);
    await this.flush();
    return saved;
  }

  async setActiveOrderId(telegramUserId, orderId) {
    await super.setActiveOrderId(telegramUserId, orderId);
    await this.flush();
  }

  async markEventProcessed(eventId) {
    await super.markEventProcessed(eventId);
    await this.flush();
  }

  flush() {
    const snapshot = JSON.stringify(this.exportState(), null, 2);
    const op = this._writeQueue.catch(() => {}).then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true });
      const tmpPath = `${this.filePath}.tmp`;
      await fs.writeFile(tmpPath, snapshot, 'utf8');
      await fs.rename(tmpPath, this.filePath);
    });
    this._writeQueue = op;
    return op;
  }
}
