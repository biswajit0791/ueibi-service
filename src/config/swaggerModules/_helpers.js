/**
 * Shared OpenAPI 3.0.3 builder helpers used by modular Swagger definition files.
 * Keeps path/parameter/response definitions concise and free of duplication.
 */

export const AUTH_SECURITY = [{ bearerAuth: [] }, { userCookie: [] }];
export const PUBLIC_SECURITY = [];

export const idPathParam = (name = 'id', description = 'Resource unique identifier (CUID / UUID)') => ({
  name,
  in: 'path',
  required: true,
  schema: { type: 'string' },
  description,
});

export const queryParam = (name, type = 'string', description = '', extra = {}) => ({
  name,
  in: 'query',
  required: false,
  schema: { type, ...extra },
  description,
});

export const jsonBody = (schema, required = true) => ({
  required,
  content: {
    'application/json': { schema },
  },
});

export const multipartBody = (properties, requiredFields = ['file']) => ({
  required: true,
  content: {
    'multipart/form-data': {
      schema: {
        type: 'object',
        ...(requiredFields.length ? { required: requiredFields } : {}),
        properties,
      },
    },
  },
});

export const jsonResp = (description, schema = { type: 'object' }) => ({
  description,
  content: {
    'application/json': { schema },
  },
});

export const binaryResp = (description, contentType = 'application/octet-stream') => ({
  description,
  content: {
    [contentType]: {
      schema: { type: 'string', format: 'binary' },
    },
  },
});

export const stdErrors = (includeForbidden = true) => ({
  400: { $ref: '#/components/responses/ValidationError' },
  401: { $ref: '#/components/responses/Unauthorized' },
  ...(includeForbidden ? { 403: { $ref: '#/components/responses/Forbidden' } } : {}),
  404: { $ref: '#/components/responses/NotFound' },
});

export const paginationQueryParams = [
  queryParam('page', 'integer', 'Page number (1-based)', { minimum: 1, default: 1 }),
  queryParam('limit', 'integer', 'Page size', { minimum: 1, maximum: 200, default: 20 }),
  queryParam('search', 'string', 'Free-text search filter'),
];
