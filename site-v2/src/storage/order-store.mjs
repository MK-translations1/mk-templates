import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * In-memory order store used by automated tests.
 */
export class MemorySiteOrderStore {
  constructor() {
    this.byId = new Map();
    this.byToken = new Map();
  }

  async init() {}

  async getById(orderId) {
    const found = this.byId.get(String(orderId));
    return found ? structuredClone(found) : null;
  }

  async getByToken(token) {
    const found = this.byToken.get(String(token));
    return found ? structuredClone(found) : null;
  }

  async save(order) {
    const copy = structuredClone(order);
    this.byId.set(copy.orderId, copy);
    this.byToken.set(copy.orderToken, copy);
    return structuredClone(copy);
  }

  size() {
    return this.byId.size;
  }
}

/**
 * Atomic persistent JSON order store (`tmp` + `rename`).
 */
export class FileSiteOrderStore extends MemorySiteOrderStore {
  constructor(filePath) {
    super();
    this.filePath = path.resolve(filePath);
    this._writeChain = Promise.resolve();
  }

  async init() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      const raw = await fs.readFile(this.filePath, 'utf8');
      const parsed = JSON.parse(raw || '{}');
      for (const order of parsed.orders || []) {
        this.byId.set(order.orderId, order);
        this.byToken.set(order.orderToken, order);
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw err;
      }
      await this._persist();
    }
  }

  async save(order) {
    const saved = await super.save(order);
    const op = this._writeChain.catch(() => {}).then(() => this._persist());
    this._writeChain = op;
    await op;
    return saved;
  }

  async _persist() {
    const tmpPath = `${this.filePath}.tmp`;
    const payload = JSON.stringify({ orders: [...this.byId.values()] }, null, 2);
    await fs.writeFile(tmpPath, payload, 'utf8');
    await fs.rename(tmpPath, this.filePath);
  }
}
