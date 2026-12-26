import { AppError } from './errors.js';

export function requireRole(role) {
  return (req, _res, next) => {
    if (!req.user) {
      return next(new AppError(401, 'UNAUTHORIZED', 'Authentication required.'));
    }
    if (req.user.role !== role) {
      return next(new AppError(403, 'FORBIDDEN', `Role "${role}" is required for this action.`));
    }
    return next();
  };
}
