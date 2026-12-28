# agentdata.shop — Backend API

Testing and evaluation environment for agentic commerce workflows.

## API Base URL
https://api.agentdata.shop

## Endpoints
- GET /api/scenarios — list test scenarios
- GET /api/scenarios/:id — get single scenario
- GET /api/match — find products by constraints
- GET /api/market-comparison — compare a revenue change with German online retail
- POST /api/cart — create your own cart
- POST /api/cart/add — add to cart
- POST /api/checkout — checkout
- POST /api/evaluate — evaluate an agent run
- GET /api/runs — get run history (public; email addresses and error texts are never stored, only whether they were given)

## Quick Start
curl https://api.agentdata.shop/api/scenarios

## Stack
Node.js + Express, deployed on Railway

## Docs
https://docs.agentdata.shop
