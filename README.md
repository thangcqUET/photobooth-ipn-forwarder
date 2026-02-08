# Mosquitto (MQTT) with Docker Compose

Quick setup to run an Eclipse Mosquitto broker via Docker Compose.

Usage:

1. Start broker:

```bash
docker compose up -d
```

2. Stop broker:

```bash
docker compose down
```

Files created:

- [docker-compose.yml](docker-compose.yml)
- [mosquitto/config/mosquitto.conf](mosquitto/config/mosquitto.conf)

Notes:

- The configuration enables anonymous access by default (`allow_anonymous true`). For production, create a password file and enable it in `mosquitto.conf` by adding `password_file /mosquitto/config/passwordfile` and use `mosquitto_passwd` to generate credentials.
- Data and logs are persisted in `mosquitto/data` and `mosquitto/log` respectively.
- If you don't need websockets, remove or comment the `listener 9001` block in the config.

---

Webhook -> MQTT forwarder
- Code: [src/index.js](src/index.js#L1)

1. Install deps:

```bash
npm install
```

2. Start the forwarder (defaults to `mqtt://localhost:1883`):

```bash
cp .env.example .env
# edit .env if needed
npm start
```

3. Example curl to simulate IPN (uses the payload you provided):

```bash
curl -s -X POST http://localhost:3000/webhook \
	-H "Content-Type: application/json" \
	-d '{
		"timestamp": 1767455070,
		"notification_type": "ORDER_PAID",
		"order": {"id":"17054bf8-e8bb-11f0-b21a-a6006ab65aca","order_id":"PAY1800695939278B657","order_status":"CAPTURED"},
		"transaction": {"id":"17e42575-e8bb-11f0-b21a-a6006ab65aca","transaction_id":"69593929085b2","transaction_status":"APPROVED"}
	}'
```

The forwarder publishes the full JSON payload to `photobooth/payments/{payment_id}/status` where `payment_id` is extracted from `order.order_id` (fallbacks to `order.id` or transaction ids).

**Webhook Authentication (Optional)**

To enable API key authentication (SePay format), set `WEBHOOK_SECRET` in `.env` or `docker-compose.yml`:

```bash
WEBHOOK_SECRET=your_secret_api_key_here
```

When enabled, webhooks must include an `Authorization` header with format `Apikey {YOUR_KEY}`:

```bash
# Example with SePay API key format
curl -X POST http://localhost:3000/webhook \
  -H "Content-Type: application/json" \
  -H "Authorization: Apikey your_secret_api_key_here" \
  -d '{"order":{"order_id":"PAY123"}}'
```

Response format:
- Success: `{ "success": true }`
- Error: `{ "success": false, "message": "error description" }`

**Transaction Deduplication**

The forwarder automatically prevents duplicate transactions using an LRU cache (in-memory by default, TTL: 1 hour). It checks uniqueness based on:
- `id` (transaction/order ID)
- `referenceCode` 
- `transferType`
- `transferAmount`

If a duplicate webhook is received (e.g., due to retry), it returns `{ "success": true, "message": "duplicate transaction ignored" }` without publishing to MQTT.

To use Redis for distributed/persistent deduplication:
```bash
# In .env or docker-compose.yml
REDIS_URL=redis://localhost:6379
CACHE_TTL=7200  # TTL in seconds (default: 3600)
```
