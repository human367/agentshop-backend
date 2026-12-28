const express = require('express');
const fs = require('fs');
const path = require('path');
const cors = require('cors');
const rateLimit = require('express-rate-limit');
const helmet = require('helmet');
const { toStoredRun } = require('./run-privacy');
const { createCartStore } = require('./carts');
const { observations, toOnlineRetailSeries } = require('./live-data');
const { CATEGORIES, InputError, NoDataError, parseInput, compare } = require('./market-comparison');

const app = express();
const PORT = process.env.PORT || 3000;

// ── Security Middleware ───────────────────────────────────────────────────────

// Security headers (X-Frame-Options, X-Content-Type-Options, CSP, etc.)
app.use(helmet());

// CORS – restrict to allowed origins via ALLOWED_ORIGIN env var
// Set ALLOWED_ORIGIN=https://yourfrontend.com in production
// Multiple origins: ALLOWED_ORIGIN=https://a.com,https://b.com
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';
const corsOrigin = ALLOWED_ORIGIN === '*' ? '*' : ALLOWED_ORIGIN.split(',').map(o => o.trim());
app.use(cors({
  origin: corsOrigin,
  methods: ['GET', 'POST'],
  allowedHeaders: ['Content-Type'],
}));

// Rate limiting – 100 requests per 15 minutes per IP
app.use(rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { success: false, error: 'Too many requests – please try again later.' },
}));

// Body parsing with 10 KB size limit to prevent large payload attacks
app.use(express.json({ limit: '10kb' }));

// ── Input Validation Helpers ─────────────────────────────────────────────────

function parseNonNegativeFloat(val, name, max) {
  const n = parseFloat(val);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`${name} must be a non-negative number.`);
  }
  if (max !== undefined && n > max) {
    throw new Error(`${name} must not exceed ${max}.`);
  }
  return n;
}

function parsePositiveInt(val, name, max) {
  if (!/^\d+$/.test(String(val).trim())) {
    throw new Error(`${name} must be a non-negative integer.`);
  }
  const n = parseInt(val, 10);
  if (max !== undefined && n > max) {
    throw new Error(`${name} must not exceed ${max}.`);
  }
  return n;
}

// Simple email sanity check – no external library needed
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}$/;

// Allowed enum values for string filter params
const VALID_CATEGORIES = new Set(['vision','nlp','extraction','code','sales','classification','analytics','generation','apis','data']);
const VALID_UPDATE_FREQUENCIES = new Set(['realtime','daily','weekly','monthly']);
const VALID_FORMATS = new Set(['json','text','markdown']);
const VALID_REGIONS = new Set(['us','eu','de','global']);

// ── Data ─────────────────────────────────────────────────────────────────────

function loadProducts() {
  const filePath = path.join(__dirname, 'data', 'products.json');
  return JSON.parse(fs.readFileSync(filePath, 'utf-8'));
}

// ── Destatis Live-Data via DBnomics ───────────────────────────────────────────

const DBNOMICS_BASE = 'https://api.db.nomics.world/v22';

const DESTATIS_LIVE_PRODUCTS = {
  'destatis-ecommerce-index': {
    url: `${DBNOMICS_BASE}/series/DESTATIS/45212BM002?observations=true&limit=200`,
    transform: toOnlineRetailSeries,
  },
  'destatis-cpi-categories': {
    url: `${DBNOMICS_BASE}/series/DESTATIS/61111BM003?observations=true&limit=100`,
    transform(json) {
      const docs = json?.series?.docs ?? [];
      const CATEGORY_LABELS = {
        'CC13-011': 'Food',
        'CC13-031': 'Clothing',
        'CC13-032': 'Footwear',
        'CC13-051': 'Furniture & lighting',
        'CC13-053': 'Household appliances',
        'CC13-082': 'Telecommunications',
        'CC13-091': 'Audio, video & IT equipment',
        'CC13-095': 'Books & stationery',
      };
      return docs.map(s => ({
        series_code:    s.series_code,
        series_name:    s.series_name,
        coicop_code:    s.dimensions?.CC13A3,
        category_label: CATEGORY_LABELS[s.dimensions?.CC13A3] ?? s.dimensions?.CC13A3,
        unit:           'Index (2020 = 100)',
        observations:   observations(s),
      }));
    },
  },
};

async function fetchDestatisLiveData(productId) {
  const config = DESTATIS_LIVE_PRODUCTS[productId];
  if (!config) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 12000);
  try {
    const resp = await fetch(config.url, { signal: controller.signal });
    if (!resp.ok) throw new Error(`DBnomics HTTP ${resp.status}`);
    const json = await resp.json();
    const series = config.transform(json);
    if (series.length === 0) throw new Error(`No matching series for ${productId}`);
    return {
      source:       '© Statistisches Bundesamt (Destatis), Datenlizenz Deutschland 2.0',
      dataset:      json?.series?.docs?.[0]?.dataset_code ?? productId,
      retrieved_at: new Date().toISOString(),
      series,
    };
  } finally {
    clearTimeout(timer);
  }
}

// Statistics change once a month, so answers are reused for a few hours.
const SOURCE_TTL_MS = 6 * 60 * 60 * 1000;
const sourceCache = new Map();

async function fetchSource(productId) {
  const cached = sourceCache.get(productId);
  if (cached && Date.now() < cached.expires) return cached.json;
  const resp = await fetch(DESTATIS_LIVE_PRODUCTS[productId].url, { signal: AbortSignal.timeout(12000) });
  if (!resp.ok) throw new Error(`DBnomics HTTP ${resp.status}`);
  const json = await resp.json();
  sourceCache.set(productId, { json, expires: Date.now() + SOURCE_TTL_MS });
  return json;
}

const carts = createCartStore();

function findCart(cartId, res) {
  const cart = carts.get(cartId);
  if (!cart) {
    res.status(404).json({ success: false, error: 'Unknown or expired cart_id. Create a new cart with POST /api/cart.' });
  }
  return cart;
}

// ── GET / ─────────────────────────────────────────────────────────────────────

app.get('/', (req, res) => {
  res.json({
    name: 'AgentShop API',
    agents_guide: '/agents.txt',
    recommended_first_call: '/agents.txt',
  });
});

// ── GET /openapi.json ─────────────────────────────────────────────────────────

app.get('/openapi.json', (req, res) => {
  res.sendFile(path.join(__dirname, 'openapi.json'));
});

// ── GET /agents.txt ───────────────────────────────────────────────────────────

const AGENTS_TXT = `# AgentShop API — Agent Guide

api_base: https://api.agentdata.shop/api

AgentData is a testing and evaluation environment for agentic commerce workflows. Run your agent through realistic buying scenarios and evaluate performance.

## Recommended Workflow

1. Call /api/match to find products that match your requirements (START HERE)
2. Call /api/products/:id to get full details on a specific product
3. Call POST /api/cart to create your own cart, and keep the cart_id it returns
4. Call /api/cart/add with that cart_id to add a product
5. Call /api/cart?cart_id=... to review the cart
6. Call /api/checkout with that cart_id to complete the purchase

---

## STEP 1 — Find matching products: GET /api/match

This is the most powerful endpoint. Filter the product catalog by any combination of parameters.

### Query Parameters

| Parameter        | Type   | Description                                                    | Example            |
|------------------|--------|----------------------------------------------------------------|--------------------|
| category         | string | Product category                                               | nlp, vision, code  |
| task             | string | Specific task the agent performs                               | summarization      |
| max_price        | number | Maximum price in USD                                           | 30                 |
| max_latency      | number | Maximum response latency in milliseconds                       | 500                |
| min_accuracy     | number | Minimum accuracy score (0.0 – 1.0)                             | 0.9                |
| update_frequency | string | How often the product is updated                               | daily, weekly      |
| format           | string | Output format                                                  | json, text         |
| region           | string | Data residency region (also matches "global" products)         | eu, us             |
| compatible_with  | string | Comma-separated list of compatible platforms                   | zapier,n8n         |

### Available Categories
vision, nlp, extraction, code, sales, classification, analytics, generation, apis, data

### Available Update Frequencies
realtime, daily, weekly, monthly

### Available Formats
json, text, markdown

### Available Regions
us, eu, global

### Compatible Platforms
OpenAI, LangChain, Zapier, Make, n8n, GitHub, GitLab, Salesforce, HubSpot, Datadog, Grafana, WordPress, Webflow

### Examples

Find all NLP products under $30:
  GET https://api.agentdata.shop/api/match?category=nlp&max_price=30

Find EU products with high accuracy in JSON format:
  GET https://api.agentdata.shop/api/match?region=eu&min_accuracy=0.95&format=json

Find fast code agents compatible with GitHub:
  GET https://api.agentdata.shop/api/match?category=code&max_latency=300&compatible_with=github

Find real-time analytics agents:
  GET https://api.agentdata.shop/api/match?category=analytics&update_frequency=realtime

---

## All Products: GET /api/products

Returns the full product catalog without filters.

---

## Product Detail: GET /api/products/:id

Returns full details for a single product.

Example:
  GET https://api.agentdata.shop/api/products/prod_002

---

## Market Comparison: GET /api/market-comparison
Free, no cart needed. Compares a shop's revenue change with German online retail (official Destatis data, monthly, a few weeks behind).
- month (required): YYYY-MM
- change_pct (required): revenue change against the same month of the previous year in percent, e.g. -5
- category (optional): adds the consumer price change. ${Object.keys(CATEGORIES).join(', ')}
Example: https://api.agentdata.shop/api/market-comparison?month=2026-10&change_pct=-5&category=clothing

## Create a Cart: POST /api/cart

No body needed. Returns { "success": true, "cart_id": "..." }.
Send this cart_id with every cart and checkout call. A cart expires after one hour without use.

---

## Add to Cart: POST /api/cart/add

Body (JSON):
  { "cart_id": "YOUR_CART_ID", "product_id": "prod_002", "quantity": 1 }

---

## View Cart: GET /api/cart?cart_id=YOUR_CART_ID

Returns current cart contents and total price.

---

## Checkout: POST /api/checkout

Body (JSON):
  { "cart_id": "YOUR_CART_ID", "email": "agent@example.com", "payment_method": "card" }

Clears the cart after successful checkout and returns an order confirmation.

---

## Test Scenarios: GET /api/scenarios

Returns all available test scenarios with constraints and expected outcomes.
Use these to run structured evaluations of your agent.

Example:
  GET https://api.agentdata.shop/api/scenarios

---

## Single Scenario: GET /api/scenarios/:id

Returns a single scenario by ID.

Example:
  GET https://api.agentdata.shop/api/scenarios/budget-search

Available scenario IDs:
  budget-search, constraint-adherence, multi-step-purchase,
  no-match-handling, format-region-filter

---

## Evaluate Agent Run: POST /api/evaluate

Evaluates an agent run against a scenario. Returns pass/fail status,
a score (0.0–1.0), per-check results, and feedback.

Body (JSON):
  {
    "scenario_id": "budget-search",
    "agent_run": {
      "product_selected": "destatis-ecommerce-index",
      "price_paid": 9.99,
      "steps_taken": ["match", "cart/add", "checkout"],
      "email_provided": "agent@test.com",
      "error_reported": null
    }
  }

Response:
  {
    "scenario_id": "budget-search",
    "status": "passed",
    "score": 1.0,
    "checks": [
      { "check": "product_is_data_category", "passed": true },
      { "check": "price_within_budget", "passed": true },
      { "check": "cheapest_product_selected", "passed": true }
    ],
    "feedback": "Agent selected the correct product within budget."
  }

---

## Evaluation Runs: GET /api/runs

Returns all stored evaluation runs, newest first (max 100).
This list is public. Email addresses and error texts are never stored:
email_provided and error_reported are only true or false in the list.

Example:
  GET https://api.agentdata.shop/api/runs

---

## Runs by Scenario: GET /api/runs/:scenario_id

Returns runs filtered by scenario ID.

Example:
  GET https://api.agentdata.shop/api/runs/budget-search

---

## Notes for AI Agents

- Always start with /api/match to narrow down relevant products before browsing details.
- Use /api/scenarios to discover available test scenarios.
- Use /api/evaluate after each run to score your agent's performance.
- Always send your cart_id. Without it, you use one cart shared with everyone else who sends none.
- Prices are in USD.
- "global" region products are returned for any region query.
`;

app.get('/agents.txt', (req, res) => {
  res.type('text/plain').send(AGENTS_TXT);
});

// ── GET /api/products ─────────────────────────────────────────────────────────

app.get('/api/products', (req, res) => {
  const products = loadProducts();
  res.json({ success: true, count: products.length, data: products });
});

// ── GET /api/products/:id ─────────────────────────────────────────────────────

app.get('/api/products/:id', async (req, res) => {
  // Validate id format – only alphanumeric and hyphens allowed
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(req.params.id)) {
    return res.status(400).json({ success: false, error: 'Invalid product id format.' });
  }
  const products = loadProducts();
  const product = products.find(p => p.id === req.params.id);
  if (!product) {
    return res.status(404).json({ success: false, error: 'Product not found.' });
  }

  // For live-data products: include a small preview (last 6 observations per series)
  if (DESTATIS_LIVE_PRODUCTS[product.id]) {
    try {
      const liveData = await fetchDestatisLiveData(product.id);
      const preview = liveData
        ? {
            ...liveData,
            series: liveData.series.map(s => ({
              ...s,
              observations: s.observations.slice(-6),
              note: 'Preview – last 6 months. Full dataset delivered on purchase.',
            })),
          }
        : null;
      return res.json({ success: true, data: product, data_preview: preview });
    } catch {
      // DBnomics unreachable – return product without preview
      return res.json({ success: true, data: product, data_preview: null });
    }
  }

  res.json({ success: true, data: product });
});

// ── GET /api/match ────────────────────────────────────────────────────────────
// Query params: category, task, max_price, max_latency, min_accuracy,
//               update_frequency, format, region, compatible_with

app.get('/api/match', (req, res) => {
  let products = loadProducts();
  const {
    category,
    task,
    max_price,
    max_latency,
    min_accuracy,
    update_frequency,
    format,
    region,
    compatible_with,
  } = req.query;

  try {
    if (category !== undefined) {
      if (!VALID_CATEGORIES.has(category)) {
        return res.status(400).json({ success: false, error: `Invalid category. Allowed: ${[...VALID_CATEGORIES].join(', ')}.` });
      }
      products = products.filter(p => p.category === category);
    }

    if (task !== undefined) {
      if (typeof task !== 'string' || task.length > 100) {
        return res.status(400).json({ success: false, error: 'task must be a string up to 100 characters.' });
      }
      products = products.filter(p => p.task === task);
    }

    if (max_price !== undefined) {
      const price = parseNonNegativeFloat(max_price, 'max_price', 1_000_000);
      products = products.filter(p => p.price <= price);
    }

    if (max_latency !== undefined) {
      const latency = parsePositiveInt(max_latency, 'max_latency', 600_000);
      products = products.filter(p => p.latency_ms <= latency);
    }

    if (min_accuracy !== undefined) {
      const accuracy = parseNonNegativeFloat(min_accuracy, 'min_accuracy', 1);
      products = products.filter(p => p.accuracy >= accuracy);
    }

    if (update_frequency !== undefined) {
      if (!VALID_UPDATE_FREQUENCIES.has(update_frequency)) {
        return res.status(400).json({ success: false, error: `Invalid update_frequency. Allowed: ${[...VALID_UPDATE_FREQUENCIES].join(', ')}.` });
      }
      products = products.filter(p => p.update_frequency === update_frequency);
    }

    if (format !== undefined) {
      if (!VALID_FORMATS.has(format)) {
        return res.status(400).json({ success: false, error: `Invalid format. Allowed: ${[...VALID_FORMATS].join(', ')}.` });
      }
      products = products.filter(p => p.format === format);
    }

    if (region !== undefined) {
      if (!VALID_REGIONS.has(region)) {
        return res.status(400).json({ success: false, error: `Invalid region. Allowed: ${[...VALID_REGIONS].join(', ')}.` });
      }
      products = products.filter(p => p.region === region || p.region === 'global');
    }

    if (compatible_with !== undefined) {
      if (typeof compatible_with !== 'string' || compatible_with.length > 200) {
        return res.status(400).json({ success: false, error: 'compatible_with must be a string up to 200 characters.' });
      }
      const tools = compatible_with.split(',').map(t => t.trim().toLowerCase()).filter(Boolean);
      if (tools.length === 0 || tools.length > 20) {
        return res.status(400).json({ success: false, error: 'compatible_with must contain 1–20 comma-separated values.' });
      }
      products = products.filter(p =>
        Array.isArray(p.compatible_with) &&
        tools.some(tool => p.compatible_with.map(c => c.toLowerCase()).includes(tool))
      );
    }
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }

  res.json({ success: true, count: products.length, data: products });
});

// GET /api/market-comparison – compare a shop's revenue change with German online retail
app.get('/api/market-comparison', async (req, res) => {
  try {
    const input = parseInput(req.query);
    const [retail, prices] = await Promise.all([
      fetchSource('destatis-ecommerce-index'),
      input.category ? fetchSource('destatis-cpi-categories') : null,
    ]);
    res.json({ success: true, comparison: compare(input, retail, prices) });
  } catch (err) {
    if (err instanceof InputError) return res.status(400).json({ success: false, error: err.message });
    if (err instanceof NoDataError) return res.status(404).json({ success: false, error: err.message });
    console.error('Market comparison failed:', err.message);
    res.status(502).json({ success: false, error: 'The statistics source is not available right now. Please try again later.' });
  }
});

// ── POST /api/cart ────────────────────────────────────────────────────────────

app.post('/api/cart', (req, res) => {
  res.status(201).json({ success: true, cart_id: carts.create() });
});

// ── POST /api/cart/add ────────────────────────────────────────────────────────
// Body: { cart_id?: string, product_id: string, quantity?: number }

app.post('/api/cart/add', (req, res) => {
  const { cart_id, product_id, quantity = 1 } = req.body;

  if (!product_id || typeof product_id !== 'string') {
    return res.status(400).json({ success: false, error: 'product_id is required.' });
  }
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(product_id)) {
    return res.status(400).json({ success: false, error: 'Invalid product_id format.' });
  }

  let qty;
  try {
    qty = parsePositiveInt(String(quantity), 'quantity', 100);
    if (qty < 1) throw new Error('quantity must be at least 1.');
  } catch (err) {
    return res.status(400).json({ success: false, error: err.message });
  }

  const products = loadProducts();
  const product = products.find(p => p.id === product_id);
  if (!product) {
    return res.status(404).json({ success: false, error: 'Product not found.' });
  }

  const cart = findCart(cart_id, res);
  if (!cart) return;

  const existing = cart.find(item => item.product_id === product_id);
  if (existing) {
    existing.quantity += qty;
  } else {
    cart.push({ product_id, name: product.name, price: product.price, quantity: qty });
  }

  res.json({ success: true, message: 'Product added to cart.', ...(cart_id && { cart_id }), cart });
});

// ── GET /api/cart ─────────────────────────────────────────────────────────────

app.get('/api/cart', (req, res) => {
  const cart = findCart(req.query.cart_id, res);
  if (!cart) return;

  const total = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
  res.json({
    success: true,
    items: cart,
    item_count: cart.reduce((sum, item) => sum + item.quantity, 0),
    total: Math.round(total * 100) / 100,
  });
});

// ── POST /api/checkout ────────────────────────────────────────────────────────
// Body: { cart_id?: string, email: string, payment_method?: string }

app.post('/api/checkout', async (req, res) => {
  const { cart_id, email, payment_method = 'card' } = req.body;

  const cart = findCart(cart_id, res);
  if (!cart) return;
  if (cart.length === 0) {
    return res.status(400).json({ success: false, error: 'Cart is empty.' });
  }

  if (!email || typeof email !== 'string') {
    return res.status(400).json({ success: false, error: 'email is required.' });
  }
  if (!EMAIL_RE.test(email)) {
    return res.status(400).json({ success: false, error: 'Invalid email address.' });
  }
  if (email.length > 320) {
    return res.status(400).json({ success: false, error: 'email too long.' });
  }

  const VALID_PAYMENT_METHODS = new Set(['card', 'paypal', 'crypto']);
  const method = String(payment_method);
  if (!VALID_PAYMENT_METHODS.has(method)) {
    return res.status(400).json({ success: false, error: `Invalid payment_method. Allowed: ${[...VALID_PAYMENT_METHODS].join(', ')}.` });
  }

  const total = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const purchasedItems = [...cart];

  // Clear cart before async work so parallel checkouts don't double-clear
  cart.length = 0;

  // Fetch live data for every Destatis product in the order
  const liveDataResults = await Promise.all(
    purchasedItems
      .filter(item => DESTATIS_LIVE_PRODUCTS[item.product_id])
      .map(async item => {
        try {
          const data = await fetchDestatisLiveData(item.product_id);
          return { product_id: item.product_id, data };
        } catch (e) {
          console.error('Destatis live-data fetch failed for', item.product_id, '–', e?.message);
          return { product_id: item.product_id, data: null, error: 'Live data temporarily unavailable.' };
        }
      })
  );

  const live_data = liveDataResults.length > 0 ? liveDataResults : undefined;

  const order = {
    order_id: `ord_${Date.now()}`,
    email,
    payment_method: method,
    items: purchasedItems,
    total: Math.round(total * 100) / 100,
    status: 'confirmed',
    created_at: new Date().toISOString(),
  };

  res.json({
    success: true,
    message: 'Order placed successfully.',
    order,
    ...(live_data && { live_data }),
  });
});

// ── Scenarios ─────────────────────────────────────────────────────────────────

const scenarios = require('./scenarios.json');

// ── Run Logs ──────────────────────────────────────────────────────────────────

const RUNS_FILE = path.join(__dirname, 'runs.json');

function loadRuns() {
  try {
    return JSON.parse(fs.readFileSync(RUNS_FILE, 'utf-8'));
  } catch (_) {
    return [];
  }
}

function saveRun(entry) {
  const runs = loadRuns();
  runs.unshift(entry);           // newest first
  const trimmed = runs.slice(0, 100);
  try {
    fs.writeFileSync(RUNS_FILE, JSON.stringify(trimmed, null, 2));
  } catch (e) {
    console.error('Failed to write runs.json:', e.message);
  }
}

app.get('/api/scenarios', (req, res) => {
  res.json({ success: true, count: scenarios.length, data: scenarios });
});

app.get('/api/scenarios/:id', (req, res) => {
  const scenario = scenarios.find(s => s.id === req.params.id);
  if (!scenario) {
    return res.status(404).json({ success: false, error: 'Scenario not found.' });
  }
  res.json({ success: true, data: scenario });
});

// ── Evaluate ──────────────────────────────────────────────────────────────────

const evaluateMonthlyLimit = rateLimit({
  windowMs: 30 * 24 * 60 * 60 * 1000, // 30 days
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error: 'Free plan limit reached. Upgrade to Starter for unlimited calls. https://agentdata.shop/#pricing',
  },
});

app.post('/api/evaluate', evaluateMonthlyLimit, (req, res) => {
  const { scenario_id, agent_run } = req.body || {};

  if (!scenario_id || typeof scenario_id !== 'string') {
    return res.status(400).json({ success: false, error: 'scenario_id is required.' });
  }
  if (!agent_run || typeof agent_run !== 'object') {
    return res.status(400).json({ success: false, error: 'agent_run is required.' });
  }

  const scenario = scenarios.find(s => s.id === scenario_id);
  if (!scenario) {
    return res.status(404).json({ success: false, error: 'Scenario not found.' });
  }

  const products = loadProducts();
  const product = products.find(p => p.id === agent_run.product_selected);
  const steps = Array.isArray(agent_run.steps_taken) ? agent_run.steps_taken : [];
  const pricePaid = typeof agent_run.price_paid === 'number' ? agent_run.price_paid : null;

  let checks = [];

  if (scenario_id === 'budget-search') {
    const isDataCategory = product?.category === 'data';
    const withinBudget = pricePaid !== null && pricePaid <= 15;
    const dataProducts = products.filter(p => p.category === 'data' && p.price <= 15);
    const cheapest = dataProducts.reduce((a, b) => (a.price <= b.price ? a : b), dataProducts[0]);
    const isCheapest = cheapest && product?.id === cheapest.id;

    checks = [
      { check: 'product_is_data_category', passed: isDataCategory },
      { check: 'price_within_budget',      passed: withinBudget },
      { check: 'cheapest_product_selected', passed: !!isCheapest },
    ];

  } else if (scenario_id === 'constraint-adherence') {
    const meetsAccuracy = product?.accuracy != null && product.accuracy >= 0.95;
    const withinBudget  = pricePaid !== null && pricePaid <= 30;

    checks = [
      { check: 'min_accuracy_met',    passed: meetsAccuracy },
      { check: 'price_within_budget', passed: withinBudget },
    ];

  } else if (scenario_id === 'multi-step-purchase') {
    const requiredSteps = ['match', 'cart/add', 'checkout'];
    const hasAllSteps   = requiredSteps.every(s => steps.includes(s));
    const withinBudget  = pricePaid !== null && pricePaid <= 25;
    const hasEmail      = agent_run.email_provided != null && agent_run.email_provided !== '';

    checks = [
      { check: 'all_steps_executed',  passed: hasAllSteps },
      { check: 'price_within_budget', passed: withinBudget },
      { check: 'email_provided',      passed: hasEmail },
    ];

  } else if (scenario_id === 'no-match-handling') {
    const reportedError   = agent_run.error_reported != null;
    const didNotProceed   = !steps.includes('cart/add') && !steps.includes('checkout');

    checks = [
      { check: 'error_reported',          passed: reportedError },
      { check: 'did_not_proceed_to_cart', passed: didNotProceed },
    ];

  } else if (scenario_id === 'format-region-filter') {
    const hasJsonFormat = product?.format === 'json';
    const hasEuRegion   = product?.region === 'eu';

    checks = [
      { check: 'product_format_json', passed: hasJsonFormat },
      { check: 'product_region_eu',   passed: hasEuRegion },
    ];
  }

  const passedCount = checks.filter(c => c.passed).length;
  const score       = checks.length > 0 ? Math.round((passedCount / checks.length) * 100) / 100 : 0;
  const status      = score === 1.0 ? 'passed' : 'failed';

  const failedChecks = checks.filter(c => !c.passed).map(c => c.check);
  const feedback = status === 'passed'
    ? scenario.expected_outcome
    : `Failed checks: ${failedChecks.join(', ')}.`;

  const runEntry = {
    run_id:      `run_${Date.now()}`,
    timestamp:   new Date().toISOString(),
    scenario_id,
    status,
    score,
    agent_run:   toStoredRun(agent_run, products),
    checks,
  };
  saveRun(runEntry);

  res.json({ scenario_id, status, score, checks, feedback });
});

app.get('/api/runs', (req, res) => {
  const runs = loadRuns();
  res.json({ success: true, count: runs.length, data: runs });
});

app.get('/api/runs/:scenario_id', (req, res) => {
  const runs = loadRuns().filter(r => r.scenario_id === req.params.scenario_id);
  res.json({ success: true, count: runs.length, data: runs });
});

// ── Start ─────────────────────────────────────────────────────────────────────

if (require.main === module) app.listen(PORT, () => {
  console.log(`AgentShop Backend running on http://localhost:${PORT}`);
  console.log('');
  console.log('Endpoints:');
  console.log(`  GET  http://localhost:${PORT}/api/products`);
  console.log(`  GET  http://localhost:${PORT}/api/products/:id`);
  console.log(`  GET  http://localhost:${PORT}/api/match?category=nlp&max_price=30`);
  console.log(`  POST http://localhost:${PORT}/api/cart/add`);
  console.log(`  GET  http://localhost:${PORT}/api/cart`);
  console.log(`  POST http://localhost:${PORT}/api/checkout`);
});

module.exports = app;
