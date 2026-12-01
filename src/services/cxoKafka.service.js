import crypto from 'node:crypto';
import { getKafkaInstance, isKafkaProducerReady, publishKafkaEvent } from '../lib/kafka.js';
import { env } from '../config/env.js';
import { prisma } from '../lib/prisma.js';
import { emitToUser } from '../lib/socket.js';

export const CXO_EVENTS = {
  SUBMISSION_CREATED: 'CXO_SUBMISSION_CREATED',
  MESSAGE_CREATED: 'CXO_MESSAGE_CREATED',
  MESSAGE_DELIVERED: 'CXO_MESSAGE_DELIVERED',
  MESSAGE_READ: 'CXO_MESSAGE_READ',
  SUBMISSION_UPDATED: 'CXO_SUBMISSION_UPDATED',
  SUBMISSION_DELETED: 'CXO_SUBMISSION_DELETED',
};

let consumer = null;
let isConsumerRunning = false;

// Bounded in-memory idempotency set so Kafka rebalances/redeliveries do not
// double-emit notifications or repeat side effects on the same instance.
const processedEventIds = new Map();
const MAX_PROCESSED_EVENTS = 2000;

function markProcessed(eventId) {
  if (!eventId) return true;
  if (processedEventIds.has(eventId)) return false;
  processedEventIds.set(eventId, Date.now());
  if (processedEventIds.size > MAX_PROCESSED_EVENTS) {
    const oldestKey = processedEventIds.keys().next().value;
    if (oldestKey) processedEventIds.delete(oldestKey);
  }
  return true;
}

/**
 * Create a durable Notification row + push real-time notification socket events.
 * Uses an eventKey guard against duplicate notification dispatch when invoked
 * from Kafka consumer retries or offline fallbacks.
 */
export async function dispatchCxoNotification({
  tenantId,
  recipientId,
  title,
  body,
  entityId,
  eventId = null,
}) {
  if (!tenantId || !recipientId) return null;

  const dedupKey = eventId ? `notif:${eventId}:${recipientId}` : null;
  if (dedupKey && processedEventIds.has(dedupKey)) {
    return null;
  }

  try {
    // Check if notification with identical title/body/recipient/entityId was
    // created within the last 10 seconds to stay idempotent across retries.
    const recentCutoff = new Date(Date.now() - 10_000);
    const existing = await prisma.notification.findFirst({
      where: {
        tenantId,
        recipientId,
        type: 'cxo_connect',
        entityType: 'cxo',
        entityId,
        title,
        createdAt: { gte: recentCutoff },
      },
    });
    if (existing) {
      if (dedupKey) markProcessed(dedupKey);
      return existing;
    }

    const notif = await prisma.notification.create({
      data: {
        tenantId,
        recipientId,
        type: 'cxo_connect',
        title,
        body,
        entityType: 'cxo',
        entityId,
      },
    });
    if (dedupKey) markProcessed(dedupKey);

    emitToUser(tenantId, recipientId, 'notification', notif);
    emitToUser(tenantId, recipientId, 'cxo:notification:new', {
      eventId: notif.id,
      notification: notif,
    });
    return notif;
  } catch (err) {
    console.warn('[CXO Notification] Failed to dispatch:', err?.message || err);
    return null;
  }
}

/**
 * Idempotent Kafka consumer projection for CXO domain events.
 * Handles durable async notifications & delivery audit verification after DB commits.
 * Never used for ephemeral typing indicators.
 */
export async function applyCxoDomainEvent(eventType, payload = {}) {
  const { eventId } = payload;
  if (eventId && !markProcessed(`evt:${eventId}`)) {
    return;
  }

  const notifications = Array.isArray(payload.notifications) ? payload.notifications : [];
  for (const item of notifications) {
    await dispatchCxoNotification({
      tenantId: payload.tenantId,
      recipientId: item.recipientId,
      title: item.title,
      body: item.body,
      entityId: item.entityId || payload.submissionId,
      eventId: eventId || crypto.randomUUID(),
    });
  }

  if (eventType === CXO_EVENTS.MESSAGE_DELIVERED && payload.submissionId && Array.isArray(payload.replyIds) && payload.replyIds.length > 0) {
    const deliveredAt = payload.deliveredAt ? new Date(payload.deliveredAt) : new Date();
    await prisma.cxoMessageReply.updateMany({
      where: {
        id: { in: payload.replyIds },
        tenantId: payload.tenantId,
        deliveryStatus: 'SENT',
      },
      data: {
        deliveryStatus: 'DELIVERED',
        deliveredAt,
      },
    }).catch(() => {});
  }
}

/**
 * Publish a post-commit CXO domain event to Kafka (or direct write-through
 * fallback when the Kafka producer is offline).
 */
export async function publishCxoEvent(eventType, payload = {}) {
  const partitionKey = payload.tenantId && payload.submissionId
    ? `${payload.tenantId}:${payload.submissionId}`
    : payload.tenantId || null;

  // Dispatch persistent notifications immediately when direct write-through is needed
  // or when we want zero-delay header notifications, while Kafka handles durable replay.
  const notifications = Array.isArray(payload.notifications) ? payload.notifications : [];
  for (const item of notifications) {
    await dispatchCxoNotification({
      tenantId: payload.tenantId,
      recipientId: item.recipientId,
      title: item.title,
      body: item.body,
      entityId: item.entityId || payload.submissionId,
      eventId: payload.eventId,
    });
  }

  if (!isKafkaProducerReady()) {
    return false;
  }

  return publishKafkaEvent(
    env.kafkaTopicCxo,
    eventType,
    payload,
    partitionKey,
  );
}

export async function initCxoKafkaConsumer() {
  if (isConsumerRunning && consumer) {
    return consumer;
  }

  try {
    const k = getKafkaInstance();
    consumer = k.consumer({
      groupId: env.kafkaGroupIdCxo,
      allowAutoTopicCreation: true,
    });

    await consumer.connect();
    await consumer.subscribe({ topic: env.kafkaTopicCxo, fromBeginning: false });

    isConsumerRunning = true;
    console.log(` Apache Kafka: CXO consumer active [topic: ${env.kafkaTopicCxo}, group: ${env.kafkaGroupIdCxo}]`);

    await consumer.run({
      eachMessage: async ({ topic, message }) => {
        try {
          const rawValue = message.value?.toString();
          if (!rawValue) return;
          const { eventType, payload } = JSON.parse(rawValue);
          await applyCxoDomainEvent(eventType, payload);
        } catch (err) {
          console.warn(`[Kafka CXO Consumer] Failed to process message on ${topic}: ${err.message}`);
        }
      },
    });

    return consumer;
  } catch (err) {
    isConsumerRunning = false;
    consumer = null;
    console.warn(` [Kafka] Notice: CXO consumer not connected (${err.message}). CXO events processed via direct write-through.`);
    return null;
  }
}

export async function stopCxoKafkaConsumer() {
  if (consumer && isConsumerRunning) {
    try {
      await consumer.disconnect();
    } catch { /* noop */ }
    isConsumerRunning = false;
    consumer = null;
  }
}
