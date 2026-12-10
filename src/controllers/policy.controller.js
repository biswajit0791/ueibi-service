import { policyService } from '../services/policy.service.js';
import { storageService } from '../services/storage/storage.service.js';
import { buildUniqueFilename, sanitizePathSegment } from '../services/storage/storageKeys.js';
import {
  createPolicySchema,
  updatePolicySchema,
  signPolicySchema,
  assignPolicySchema,
  reminderSchema,
  sendPolicyMessagesSchema,
  publishPolicySchema,
  bulkArchivePoliciesSchema,
  policyIdParamSchema,
  listPoliciesQuerySchema,
  versionHistoryQuerySchema,
  complianceRegistryQuerySchema,
  pendingComplianceQuerySchema,
  notificationHistoryQuerySchema,
  policyIdQuerySchema,
  createPolicyVersionSchema,
  restorePolicyVersionSchema,
} from '../validations/policy.schema.js';

export async function getMyPolicies(req, res, next) {
  try {
    const policies = await policyService.getMyPolicies({
      tenantId: req.tenantId,
      userId: req.user.id,
    });
    res.json({ items: policies });
  } catch (err) {
    next(err);
  }
}

export async function getMyPolicyById(req, res, next) {
  try {
    const parsedParams = policyIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid policy ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const policies = await policyService.getMyPolicies({
      tenantId: req.tenantId,
      userId: req.user.id,
    });
    const policy = policies.find(p => p.id === id);
    if (!policy) {
      return res.status(404).json({ error: 'Policy not found or not assigned to you' });
    }
    res.json(policy);
  } catch (err) {
    next(err);
  }
}

export async function signPolicy(req, res, next) {
  try {
    const parsedParams = policyIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid policy ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const parsed = signPolicySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }

    const result = await policyService.signPolicy({
      tenantId: req.tenantId,
      user: req.user,
      policyId: id,
      req,
    });

    res.json(result);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function listPolicies(req, res, next) {
  try {
    const parsedQuery = listPoliciesQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsedQuery.error.issues });
    }
    const { status, category, search, includeArchived, sortBy, sortOrder, page, limit } = parsedQuery.data;
    const result = await policyService.listPolicies({
      tenantId: req.tenantId,
      status,
      category,
      search,
      includeArchived,
      sortBy,
      sortOrder,
      page: page || 1,
      limit: limit || 50,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
}

export async function getPolicyById(req, res, next) {
  try {
    const parsedParams = policyIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid policy ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const policy = await policyService.getPolicyById({
      tenantId: req.tenantId,
      id,
    });
    res.json(policy);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function createPolicy(req, res, next) {
  try {
    const parsed = createPolicySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues?.[0]?.message || 'Validation failed', details: parsed.error.issues });
    }

    const policy = await policyService.createPolicy({
      tenantId: req.tenantId,
      user: req.user,
      data: parsed.data,
      req,
    });

    res.status(201).json(policy);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function updatePolicy(req, res, next) {
  try {
    const parsedParams = policyIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid policy ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const parsed = updatePolicySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues?.[0]?.message || 'Validation failed', details: parsed.error.issues });
    }

    const updated = await policyService.updatePolicy({
      tenantId: req.tenantId,
      user: req.user,
      id,
      data: parsed.data,
      req,
    });

    res.json(updated);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function publishPolicy(req, res, next) {
  try {
    const parsedParams = policyIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid policy ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const parsed = publishPolicySchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }
    const { assignees } = parsed.data;
    const published = await policyService.publishPolicy({
      tenantId: req.tenantId,
      user: req.user,
      id,
      assignees,
      req,
    });
    res.json(published);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function archivePolicy(req, res, next) {
  try {
    const parsedParams = policyIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid policy ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const result = await policyService.archivePolicy({
      tenantId: req.tenantId,
      user: req.user,
      id,
      req,
    });
    res.json(result);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function restorePolicy(req, res, next) {
  try {
    const parsedParams = policyIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid policy ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const result = await policyService.restorePolicy({
      tenantId: req.tenantId,
      user: req.user,
      id,
      req,
    });
    res.json(result);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function bulkArchivePolicies(req, res, next) {
  try {
    const parsed = bulkArchivePoliciesSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues?.[0]?.message || 'Validation failed', details: parsed.error.issues });
    }
    const result = await policyService.bulkArchivePolicies({
      tenantId: req.tenantId,
      user: req.user,
      policyIds: parsed.data.policyIds,
      req,
    });
    res.json(result);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function uploadPolicyAttachment(req, res, next) {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Please select a PDF or DOCX file to upload.' });
    }
    const tenantId = req.tenantId || req.user?.tenantId;
    const storedName = buildUniqueFilename(req.file.originalname, 'policy');
    const key = `tenants/${sanitizePathSegment(tenantId)}/policies/${storedName}`;
    const stored = await storageService.putObject({
      key,
      buffer: req.file.buffer,
      contentType: req.file.mimetype || 'application/octet-stream',
    });
    res.status(201).json({
      success: true,
      fileName: storedName,
      originalName: req.file.originalname,
      fileUrl: stored.url,
      path: stored.url,
      storageKey: stored.storageKey,
      mimeType: req.file.mimetype,
      size: req.file.size,
    });
  } catch (err) {
    next(err);
  }
}

export async function downloadPolicyAttachment(req, res, next) {
  try {
    const parsedParams = policyIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid policy ID parameter' });
    }
    const resolved = await policyService.resolvePolicyAttachment({
      tenantId: req.tenantId,
      user: req.user,
      policyId: parsedParams.data.id,
      versionId: req.query?.versionId ? String(req.query.versionId) : null,
    });
    res.setHeader('Content-Type', resolved.mimeType);
    res.setHeader('Content-Disposition', `inline; filename="${encodeURIComponent(resolved.originalName)}"`);
    if (typeof resolved.contentLength === 'number') {
      res.setHeader('Content-Length', resolved.contentLength);
    }
    resolved.stream.pipe(res);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function getVersionHistory(req, res, next) {
  try {
    const parsedQuery = versionHistoryQuerySchema.safeParse(req.query || {});
    if (!parsedQuery.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsedQuery.error.issues });
    }
    const result = await policyService.getVersionHistory({
      tenantId: req.tenantId,
      ...parsedQuery.data,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
}

export async function getComplianceOverview(req, res, next) {
  try {
    const parsedQuery = complianceRegistryQuerySchema.safeParse(req.query || {});
    if (!parsedQuery.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsedQuery.error.issues });
    }
    const result = await policyService.getComplianceOverview({
      tenantId: req.tenantId,
      ...parsedQuery.data,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
}

export async function sendPolicyMessages(req, res, next) {
  try {
    const parsed = sendPolicyMessagesSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues?.[0]?.message || 'Validation failed',
        details: parsed.error.issues,
      });
    }
    const result = await policyService.sendPolicyMessages({
      tenantId: req.tenantId,
      user: req.user,
      data: parsed.data,
      req,
    });
    res.status(201).json(result);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function getNotificationHistory(req, res, next) {
  try {
    const parsedQuery = notificationHistoryQuerySchema.safeParse(req.query || {});
    if (!parsedQuery.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsedQuery.error.issues });
    }
    const result = await policyService.getNotificationHistory({
      tenantId: req.tenantId,
      ...parsedQuery.data,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
}

export async function deletePolicy(req, res, next) {
  try {
    const parsedParams = policyIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid policy ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const result = await policyService.deletePolicy({
      tenantId: req.tenantId,
      user: req.user,
      id,
      req,
    });
    res.json(result);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function assignPolicy(req, res, next) {
  try {
    const parsedParams = policyIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid policy ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const parsed = assignPolicySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues?.[0]?.message || 'Validation failed', details: parsed.error.issues });
    }

    const result = await policyService.assignPolicy({
      tenantId: req.tenantId,
      user: req.user,
      policyId: id,
      data: parsed.data,
      req,
    });

    res.json(result);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function getComplianceRegistry(req, res, next) {
  try {
    const parsedQuery = complianceRegistryQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsedQuery.error.issues });
    }
    const { policyId, search, page, limit } = parsedQuery.data;
    const result = await policyService.getComplianceRegistry({
      tenantId: req.tenantId,
      policyId,
      search,
      page: page || 1,
      limit: limit || 50,
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
}

export async function getPendingCompliance(req, res, next) {
  try {
    const parsedQuery = pendingComplianceQuerySchema.safeParse(req.query || {});
    if (!parsedQuery.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsedQuery.error.issues });
    }
    const result = await policyService.getPendingCompliance({
      tenantId: req.tenantId,
      ...parsedQuery.data,
    });
    res.json({ items: result });
  } catch (err) {
    next(err);
  }
}

export async function sendReminders(req, res, next) {
  try {
    const parsedParams = policyIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      return res.status(400).json({ error: 'Invalid policy ID parameter', details: parsedParams.error.issues });
    }
    const { id } = parsedParams.data;
    const parsed = reminderSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }

    const result = await policyService.sendReminders({
      tenantId: req.tenantId,
      user: req.user,
      policyId: id,
      data: parsed.data,
      req,
    });

    res.json(result);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function exportComplianceCSV(req, res, next) {
  try {
    const parsedQuery = policyIdQuerySchema.safeParse(req.query);
    if (!parsedQuery.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsedQuery.error.issues });
    }
    const { policyId } = parsedQuery.data;
    const csvContent = await policyService.exportComplianceCSV({
      tenantId: req.tenantId,
      policyId,
    });

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="compliance_registry_${Date.now()}.csv"`);
    res.status(200).send(csvContent);
  } catch (err) {
    next(err);
  }
}

export async function getPolicyVersions(req, res, next) {
  try {
    const { id } = req.params;
    const versions = await policyService.getPolicyVersions({
      tenantId: req.tenantId,
      policyId: id,
    });
    res.json(versions);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function getPolicyVersionById(req, res, next) {
  try {
    const { id, versionId } = req.params;
    const version = await policyService.getPolicyVersionById({
      tenantId: req.tenantId,
      policyId: id,
      versionId,
    });
    res.json(version);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function createPolicyVersion(req, res, next) {
  try {
    const { id } = req.params;
    const parsed = createPolicyVersionSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }

    const version = await policyService.createPolicyVersion({
      tenantId: req.tenantId,
      policyId: id,
      user: req.user,
      data: parsed.data,
      req,
    });

    res.status(201).json(version);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function publishPolicyVersion(req, res, next) {
  try {
    const { id, versionId } = req.params;
    const { assignees } = req.body || {};

    const published = await policyService.publishPolicyVersion({
      tenantId: req.tenantId,
      policyId: id,
      versionId,
      user: req.user,
      assignees,
      req,
    });

    res.json(published);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}

export async function restorePolicyVersion(req, res, next) {
  try {
    const { id, versionId } = req.params;
    const parsed = restorePolicyVersionSchema.safeParse(req.body || {});
    if (!parsed.success) {
      return res.status(400).json({ error: 'Validation failed', details: parsed.error.issues });
    }

    const restored = await policyService.restorePolicyVersion({
      tenantId: req.tenantId,
      policyId: id,
      versionId,
      user: req.user,
      data: parsed.data,
      req,
    });

    res.status(201).json(restored);
  } catch (err) {
    if (err.status) {
      return res.status(err.status).json({ error: err.message });
    }
    next(err);
  }
}
