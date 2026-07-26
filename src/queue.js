/**
 * MessageQueue — Fila FIFO por utilizador com limite de concorrência global.
 *
 * Estrutura:
 *   userQueues: Map<userId, Function[]>   — fila FIFO de handlers por utilizador
 *   processing: Map<userId, boolean>      — flag "está a processar" por utilizador
 *   activeCount: number                   — total de operações a correr agora
 *
 * Garantias:
 *   - Mensagens do mesmo utilizador processadas em ordem (sequencial por user)
 *   - Utilizadores diferentes processados em paralelo (até MAX_CONCURRENT)
 *   - Nunca ultrapassa MAX_CONCURRENT operações simultâneas no total
 */

const MAX_CONCURRENT = 10; // máximo de operações simultâneas em toda a aplicação

class MessageQueue {
  constructor() {
    /** @type {Map<string, Array<() => Promise<void>>>} */
    this.userQueues = new Map();
    /** @type {Map<string, boolean>} */
    this.processing = new Map();
    this.activeCount = 0;
  }

  /**
   * Adiciona uma mensagem à fila do utilizador e tenta processar.
   * @param {string} userId
   * @param {() => Promise<void>} handler
   */
  enqueue(userId, handler) {
    if (!this.userQueues.has(userId)) {
      this.userQueues.set(userId, []);
    }
    this.userQueues.get(userId).push(handler);
    this._processUser(userId);
  }

  /** Processa o próximo item da fila do utilizador (se possível). */
  async _processUser(userId) {
    // Já está a processar este utilizador → espera a vez
    if (this.processing.get(userId)) return;

    const queue = this.userQueues.get(userId);
    if (!queue || queue.length === 0) {
      this.userQueues.delete(userId);
      return;
    }

    // Limite global atingido → reagenda para daqui a 200ms
    if (this.activeCount >= MAX_CONCURRENT) {
      setTimeout(() => this._processUser(userId), 200);
      return;
    }

    // Marca como "a processar" e ocupa um slot global
    this.processing.set(userId, true);
    this.activeCount++;

    const handler = queue.shift(); // FIFO — remove o primeiro

    try {
      await handler();
    } catch (err) {
      console.error(`[Queue] Erro ao processar mensagem de ${userId}:`, err.message);
    } finally {
      this.activeCount--;
      this.processing.set(userId, false);

      // Processa o próximo da fila deste utilizador (se houver)
      if (queue.length > 0) {
        setImmediate(() => this._processUser(userId));
      } else {
        this.userQueues.delete(userId);
        this.processing.delete(userId);
      }
    }
  }

  /** Estatísticas actuais da fila. */
  stats() {
    let totalPending = 0;
    for (const q of this.userQueues.values()) totalPending += q.length;
    return {
      active: this.activeCount,
      maxConcurrent: MAX_CONCURRENT,
      usersWaiting: this.userQueues.size,
      totalPending,
    };
  }
}

export const messageQueue = new MessageQueue();
