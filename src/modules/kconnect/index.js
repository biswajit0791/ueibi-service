/**
 * K-Connect — Karyam Assistant.
 *
 * Self-contained module: the only line outside this folder is the router mount
 * in src/app.js. Disable with KCONNECT_ENABLED=false.
 *
 *   POST /kconnect/ask       question → answer (reply, cards, follow-ups)
 *   GET  /kconnect/summary   launcher badge + welcome counts
 *   GET  /kconnect/suggest   # (goals/tasks), @ (people) and policy typeahead
 *
 * Read-only: every answer is read from existing tables through the same
 * visibility rules as the owning module. No schema changes, no writes.
 */
import { Router } from 'express';
import { kconnectConfig } from './config.js';
import routes from './kconnect.routes.js';

export const kconnectRouter = kconnectConfig.enabled ? routes : Router();
