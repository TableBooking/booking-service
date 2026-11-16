import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Channel, ChannelModel, ConfirmChannel, ConsumeMessage, connect, Options } from 'amqplib';
import { CONFIG, Settings } from '../config';
import { ProjectionService } from '../booking/projection.service';
import { CANCELLATION_REJECTED, parseLifecycleEvent, STATE_CHANGED } from './events';

export const EXCHANGE = 'restaurant.events';
export const RETRY_EXCHANGE = 'restaurant.retry';
export const DLX = 'restaurant.dlx';
export const QUEUE = 'booking.lifecycle.q';
export const RETRY_QUEUE = `${QUEUE}.retry`;
export const DLQ = `${QUEUE}.dlq`;

interface PendingPublish {
  returned: boolean;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

@Injectable()
export class RabbitService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(RabbitService.name);
  private connection?: ChannelModel;
  private publisher?: ConfirmChannel;
  private consumer?: Channel;
  private consumerTag?: string;
  private reconnectTimer?: NodeJS.Timeout;
  private connecting?: Promise<void>;
  private stopping = false;
  private readonly pending = new Map<string, PendingPublish>();
  private readonly handlers = new Set<Promise<void>>();

  constructor(@Inject(CONFIG) private readonly config: Settings, private readonly projections: ProjectionService) {}

  get connected(): boolean { return !!this.publisher && !!this.consumerTag; }

  onModuleInit(): void {
    this.reconnectTimer = setInterval(() => { void this.ensureConnection(); }, this.config.rabbitReconnectMs);
    this.reconnectTimer.unref();
    void this.ensureConnection();
  }

  private ensureConnection(): Promise<void> {
    if (this.stopping || this.connected) return Promise.resolve();
    if (this.connecting) return this.connecting;
    this.connecting = this.open().finally(() => { this.connecting = undefined; });
    return this.connecting;
  }

  private async open(): Promise<void> {
    let connection: ChannelModel | undefined;
    try {
      connection = await connect(this.config.rabbitmqUrl, { timeout: 5000 });
      this.connection = connection;
      connection.on('error', () => this.logger.warn('RabbitMQ connection error; reconnecting'));
      connection.on('close', () => {
        if (this.connection === connection) this.invalidate();
      });
      const publisher = await connection.createConfirmChannel();
      publisher.on('error', () => this.logger.warn('RabbitMQ publisher channel error'));
      publisher.on('close', () => { if (this.connection === connection) this.invalidate(); });
      publisher.on('return', message => {
        const pending = this.pending.get(message.properties.messageId ?? '');
        if (pending) pending.returned = true;
      });
      const consumer = await connection.createChannel();
      consumer.on('error', () => this.logger.warn('RabbitMQ consumer channel error'));
      consumer.on('close', () => { if (this.connection === connection) this.invalidate(); });
      await this.declareTopology(consumer);
      await consumer.prefetch(10);
      this.publisher = publisher;
      this.consumer = consumer;
      const subscription = await consumer.consume(QUEUE, message => {
        if (!message) { this.invalidate(); return; }
        const handler = this.consume(message, consumer);
        this.handlers.add(handler);
        void handler.finally(() => this.handlers.delete(handler));
      }, { noAck: false });
      this.consumerTag = subscription.consumerTag;
      this.logger.log('RabbitMQ lifecycle consumer connected');
    } catch {
      if (this.connection === connection) this.invalidate();
      else if (connection) await connection.close().catch(() => undefined);
      this.logger.warn('RabbitMQ unavailable; HTTP requests continue through the database outbox');
    }
  }

  private async declareTopology(channel: Channel): Promise<void> {
    await channel.assertExchange(EXCHANGE, 'topic', { durable: true });
    await channel.assertExchange(RETRY_EXCHANGE, 'direct', { durable: true });
    await channel.assertExchange(DLX, 'direct', { durable: true });
    await channel.assertQueue(DLQ, { durable: true });
    await channel.bindQueue(DLQ, DLX, QUEUE);
    await channel.assertQueue(QUEUE, {
      durable: true, arguments: { 'x-dead-letter-exchange': DLX, 'x-dead-letter-routing-key': QUEUE },
    });
    await channel.bindQueue(QUEUE, EXCHANGE, STATE_CHANGED);
    await channel.bindQueue(QUEUE, EXCHANGE, CANCELLATION_REJECTED);
    await channel.assertQueue(RETRY_QUEUE, {
      durable: true,
      arguments: {
        'x-message-ttl': this.config.retryDelayMs,
        'x-dead-letter-exchange': '', 'x-dead-letter-routing-key': QUEUE,
      },
    });
    await channel.bindQueue(RETRY_QUEUE, RETRY_EXCHANGE, QUEUE);
  }

  async publish(exchange: string, routingKey: string, content: Buffer, properties: Options.Publish = {}): Promise<void> {
    const channel = this.publisher;
    if (!channel) throw new Error('RabbitMQ publisher unavailable');
    const messageId = randomUUID();
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(messageId);
        reject(new Error('RabbitMQ publisher confirm timed out'));
        this.invalidate();
      }, this.config.publishTimeoutMs);
      this.pending.set(messageId, { returned: false, reject, timer });
      try {
        channel.publish(exchange, routingKey, content, {
          ...properties, persistent: true, mandatory: true, messageId,
          contentType: 'application/json',
        }, (error: unknown) => {
          const pending = this.pending.get(messageId);
          if (!pending) return;
          clearTimeout(pending.timer);
          this.pending.delete(messageId);
          if (error || pending.returned) reject(new Error(pending.returned ? 'RabbitMQ message was unroutable' : 'RabbitMQ publish was not confirmed'));
          else resolve();
        });
      } catch {
        clearTimeout(timer);
        this.pending.delete(messageId);
        reject(new Error('RabbitMQ publish failed'));
      }
    });
  }

  private async consume(message: ConsumeMessage, channel: Channel): Promise<void> {
    try {
      const event = parseLifecycleEvent(message.content);
      await this.projections.apply(event);
      channel.ack(message);
    } catch {
      const raw = message.properties.headers?.['x-booking-retry-count'];
      const retries = typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 ? raw : 0;
      const exhausted = retries >= this.config.maxRetries;
      try {
        await this.publish(exhausted ? DLX : RETRY_EXCHANGE, QUEUE, message.content, {
          type: message.properties.type,
          correlationId: message.properties.correlationId,
          headers: { ...message.properties.headers, 'x-booking-retry-count': retries + 1 },
        });
        channel.ack(message);
        this.logger.warn({ action: exhausted ? 'lifecycle-event-dead-lettered' : 'lifecycle-event-retry',
          retryCount: retries + 1, correlationId: message.properties.correlationId });
      } catch {
        // Closing the connection requeues the original unacked delivery and pauses until reconnect.
        this.invalidate();
      }
    }
  }

  private invalidate(): void {
    const connection = this.connection;
    this.connection = undefined;
    this.publisher = undefined;
    this.consumer = undefined;
    this.consumerTag = undefined;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('RabbitMQ connection closed'));
    }
    this.pending.clear();
    if (connection) void connection.close().catch(() => undefined);
  }

  async onModuleDestroy(): Promise<void> {
    this.stopping = true;
    clearInterval(this.reconnectTimer);
    await this.connecting;
    if (this.consumer && this.consumerTag) await this.consumer.cancel(this.consumerTag).catch(() => undefined);
    await Promise.allSettled([...this.handlers]);
    const connection = this.connection;
    this.invalidate();
    if (connection) await connection.close().catch(() => undefined);
  }
}
