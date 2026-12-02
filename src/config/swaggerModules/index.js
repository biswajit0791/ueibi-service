import { coreAndComplianceSwagger } from './coreAndCompliance.swagger.js';
import { workforceAndPerformanceSwagger } from './workforceAndPerformance.swagger.js';
import { hrLifecycleAndOnboardingSwagger } from './hrLifecycleAndOnboarding.swagger.js';
import { platformAndMasterDataSwagger } from './platformAndMasterData.swagger.js';

const MODULES = [
  coreAndComplianceSwagger,
  workforceAndPerformanceSwagger,
  hrLifecycleAndOnboardingSwagger,
  platformAndMasterDataSwagger,
];

/**
 * Merges all modular Swagger definitions (tags, schemas, paths, socketEvents)
 * into a single extension object for src/config/swagger.js.
 */
export function mergeSwaggerExtension(baseDefinition, ext) {
  if (!ext) return baseDefinition;

  if (Array.isArray(ext.tags) && ext.tags.length > 0) {
    const existing = new Map((baseDefinition.tags || []).map((t) => [t.name, t]));
    for (const tag of ext.tags) {
      if (tag?.name && !existing.has(tag.name)) {
        existing.set(tag.name, tag);
      }
    }
    baseDefinition.tags = [...existing.values()];
  }

  if (ext.schemas) {
    baseDefinition.components = baseDefinition.components || {};
    baseDefinition.components.schemas = {
      ...(baseDefinition.components.schemas || {}),
      ...ext.schemas,
    };
  }

  if (ext.paths) {
    const mergedPaths = { ...(baseDefinition.paths || {}) };
    for (const [pathKey, methods] of Object.entries(ext.paths)) {
      mergedPaths[pathKey] = { ...(mergedPaths[pathKey] || {}), ...methods };
    }
    baseDefinition.paths = mergedPaths;
  }

  if (ext.socketEvents) {
    baseDefinition['x-socket-events'] = {
      ...(baseDefinition['x-socket-events'] || {}),
      ...ext.socketEvents,
    };
  }

  return baseDefinition;
}

export const swaggerModules = MODULES.reduce(
  (acc, mod) => {
    if (mod.tags) acc.tags.push(...mod.tags);
    if (mod.schemas) Object.assign(acc.schemas, mod.schemas);
    if (mod.paths) {
      for (const [p, methods] of Object.entries(mod.paths)) {
        acc.paths[p] = { ...(acc.paths[p] || {}), ...methods };
      }
    }
    if (mod.socketEvents) Object.assign(acc.socketEvents, mod.socketEvents);
    return acc;
  },
  { tags: [], schemas: {}, paths: {}, socketEvents: {} },
);
