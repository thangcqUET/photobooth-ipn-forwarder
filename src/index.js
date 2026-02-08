require('dotenv').config();
const express = require('express');
const mqtt = require('mqtt');
const crypto = require('crypto');
const { LRUCache } = require('lru-cache');

const PORT = process.env.PORT || 3000;
const MQTT_URL = process.env.MQTT_URL || 'mqtt://localhost:1883';
const MQTT_USER = process.env.MQTT_USER || undefined;
const MQTT_PASS = process.env.MQTT_PASS || undefined;
const MQTT_TOPIC_TEMPLATE = process.env.MQTT_TOPIC_TEMPLATE || 'photobooth/payments/{payment_id}/status';
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || undefined;
const REDIS_URL = process.env.REDIS_URL || undefined;
const CACHE_TTL = parseInt(process.env.CACHE_TTL || '3600') * 1000; // seconds to ms

const mqttOptions = {};
if (MQTT_USER) mqttOptions.username = MQTT_USER;
if (MQTT_PASS) mqttOptions.password = MQTT_PASS;

const client = mqtt.connect(MQTT_URL, mqttOptions);

client.on('connect', () => {
  console.log('Connected to MQTT broker at', MQTT_URL);
});
client.on('error', (err) => {
  console.error('MQTT error', err && err.message ? err.message : err);
});

// Transaction deduplication cache
let cache;
let redisClient;

if (REDIS_URL) {
  // Use Redis for distributed/persistent deduplication
  const redis = require('redis');
  redisClient = redis.createClient({ url: REDIS_URL });
  redisClient.connect().then(() => {
    console.log('Connected to Redis at', REDIS_URL);
    cache = {
      async has(key) {
        const exists = await redisClient.exists(key);
        return exists === 1;
      },
      async set(key) {
        await redisClient.setEx(key, Math.floor(CACHE_TTL / 1000), '1');
      }
    };
  }).catch(err => {
    console.error('Redis connection failed, falling back to in-memory cache:', err.message);
    cache = new LRUCache({ max: 10000, ttl: CACHE_TTL });
  });
} else {
  // Use in-memory LRU cache
  cache = new LRUCache({ max: 10000, ttl: CACHE_TTL });
  console.log('Using in-memory cache for deduplication (TTL:', CACHE_TTL / 1000, 'seconds)');
}

const app = express();
app.use(express.json());

// Middleware to verify webhook signature (optional)
// SePay format: Authorization: Apikey {API_KEY}
function verifySignature(req, res, next) {
  if (!WEBHOOK_SECRET) {
    // Skip verification if no secret configured
    return next();
  }

  const authHeader = req.headers['authorization'];
  if (!authHeader) {
    console.warn('Authorization header missing');
    return res.status(401).json({ success: false, message: 'authorization required' });
  }

  // Parse "Apikey {key}" format
  const match = authHeader.match(/^Apikey\s+(.+)$/i);
  if (!match) {
    console.warn('Invalid Authorization format, expected: Apikey {key}');
    return res.status(401).json({ success: false, message: 'invalid authorization format' });
  }

  const apiKey = match[1];
  if (apiKey !== WEBHOOK_SECRET) {
    console.warn('Invalid API key');
    return res.status(401).json({ success: false, message: 'invalid api key' });
  }

  next();
}

function extractPaymentId(body) {
  if (!body) return null;
  
  // Priority 1: Extract from content field (SePay webhook format)
  if (body.content) {
    // Return the entire content as payment ID
    // User can put payment ID directly in content field
    return body.content.trim();
  }
  
  // Priority 2: SePay transaction ID
  if (body.id) return String(body.id);
  
  // Fallback: Other formats (for backward compatibility)
  if (body.order && body.order.order_id) return body.order.order_id;
  if (body.order && body.order.id) return body.order.id;
  if (body.transaction && body.transaction.transaction_id) return body.transaction.transaction_id;
  if (body.transaction && body.transaction.id) return body.transaction.id;
  
  return null;
}

// Generate unique transaction key for deduplication
// Combines: id, referenceCode, transferType, transferAmount (SePay recommendation)
function generateTransactionKey(body) {
  const parts = [];
  
  // Try multiple id fields
  const id = body.id || 
             (body.transaction && body.transaction.id) ||
             (body.order && body.order.id) ||
             body.transaction_id;
  if (id) parts.push(`id:${id}`);
  
  const refCode = body.referenceCode || body.reference_number;
  if (refCode) parts.push(`ref:${refCode}`);
  
  const transferType = body.transferType || body.transfer_type;
  if (transferType) parts.push(`type:${transferType}`);
  
  const amount = body.transferAmount || body.transfer_amount || body.amount_in || body.amount_out;
  if (amount) parts.push(`amt:${amount}`);
  
  return parts.length > 0 ? parts.join('|') : null;
}

app.post('/webhook', verifySignature, async (req, res) => {
  const body = req.body;
  const paymentId = extractPaymentId(body);

  if (!paymentId) {
    console.warn('Webhook received but no payment id found');
    return res.status(400).json({ success: false, message: 'payment_id not found in payload' });
  }

  // Check for duplicate transaction
  const txKey = generateTransactionKey(body);
  if (txKey && cache) {
    try {
      const isDuplicate = cache.has ? await cache.has(txKey) : cache.get(txKey);
      if (isDuplicate) {
        console.log('Duplicate transaction detected, skipping:', txKey);
        return res.status(200).json({ success: true, message: 'duplicate transaction ignored' });
      }
      // Mark as processed
      if (cache.set) {
        await cache.set(txKey);
      } else {
        cache.set(txKey, true);
      }
    } catch (cacheErr) {
      console.error('Cache error:', cacheErr.message);
      // Continue processing if cache fails
    }
  }

  const topic = MQTT_TOPIC_TEMPLATE.replace('{payment_id}', paymentId);
  const message = JSON.stringify(body);

  client.publish(topic, message, { qos: 0, retain: false }, (err) => {
    if (err) {
      console.error('Failed to publish MQTT message', err);
      return res.status(500).json({ success: false, message: 'failed to publish' });
    }
    console.log('Published to', topic);
    return res.status(200).json({ success: true });
  });
});

app.get('/', (req, res) => res.send('IPN -> MQTT forwarder running'));

app.listen(PORT, () => {
  console.log(`Server listening on port ${PORT}`);
});
