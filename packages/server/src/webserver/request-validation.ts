export function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && !!value.trim()
}

export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
