import { AppError } from './errors.js';

export function validate(schema, source = 'body') {
  return (req, _res, next) => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      const first = result.error.issues[0];
      const field = first?.path?.length ? `${first.path.join('.')}: ` : '';
      return next(new AppError(400, 'VALIDATION_ERROR', `${field}${first?.message || 'Invalid input.'}`));
    }
    req.validated = req.validated || {};
    req.validated[source] = result.data;
    next();
  };
}
