/**
 * Express middleware propagating per-request ALS context (`requestContextStorage`)
 * and normalized OAuth / token claims (`runWithAuthContext`).
 */

import type { RequestHandler } from 'express'
import { runWithAuthContext as propagateCtx } from '../../../auth/auth-context.js'
import type { TokenClaims } from '../../../auth/index.js'
import type { AuthRequest } from '../../../auth/middleware.js'
import { getRequestContext, requestContextStorage, type RequestContext } from '../../../utils/request-context.js'
import { isRecord } from '../../../utils/type-guards.js'
import { getClientIp } from '../security.js'
import { extractSessionId } from './protocol-route-handlers.js'

const RESERVED_CLAIM_KEYS = new Set([
    'sub',
    'scopes',
    'exp',
    'iat',
    'iss',
    'aud',
    'nbf',
    'jti',
    'client_id',
    '__proto__',
    'constructor',
    'prototype',
])

function extractNormalizedAuthClaims(rawAuth: Record<string, unknown>): TokenClaims {
    const sub =
        (typeof rawAuth['sub'] === 'string' ? rawAuth['sub'] : undefined) ??
        (typeof rawAuth['subject'] === 'string' ? rawAuth['subject'] : undefined) ??
        (typeof rawAuth['clientId'] === 'string' ? rawAuth['clientId'] : undefined) ??
        'unknown'
    const rawScopes = rawAuth['scopes']
    const scopes = Array.isArray(rawScopes)
        ? rawScopes.filter((s): s is string => typeof s === 'string')
        : []
    const rawAud = rawAuth['aud']
    const validAud =
        typeof rawAud === 'string' ||
        (Array.isArray(rawAud) && rawAud.every((a): a is string => typeof a === 'string'))
            ? rawAud
            : undefined

    const claims: TokenClaims = {
        sub,
        scopes,
        exp: typeof rawAuth['exp'] === 'number' ? rawAuth['exp'] : 0,
        iat: typeof rawAuth['iat'] === 'number' ? rawAuth['iat'] : 0,
        ...(typeof rawAuth['iss'] === 'string' ? { iss: rawAuth['iss'] } : {}),
        ...(validAud !== undefined ? { aud: validAud } : {}),
        ...(typeof rawAuth['nbf'] === 'number' ? { nbf: rawAuth['nbf'] } : {}),
        ...(typeof rawAuth['jti'] === 'string' ? { jti: rawAuth['jti'] } : {}),
        ...(typeof rawAuth['client_id'] === 'string' ? { client_id: rawAuth['client_id'] } : {}),
    }
    for (const k in rawAuth) {
        if (!Object.hasOwn(rawAuth, k)) continue
        if (!RESERVED_CLAIM_KEYS.has(k)) {
            claims[k] = rawAuth[k]
        }
    }
    return claims
}

// [BOUNDARY] `networkTransport` defaults to `true`, `ephemeralSessionProject` is initialized per request in stateless mode, and `RESERVED_CLAIM_KEYS` are filtered when copying `rawAuth` claims.
export function createPropagateContextMiddleware(
    stateless = false,
    getDefaultRequestContext?: () => Pick<
        RequestContext,
        'agentHealing' | 'hasProjectRegistry' | 'projectRegistry' | 'networkTransport'
    >
): RequestHandler {
    return (req: AuthRequest, _res, next) => {
        const tokenClaims = req.tokenClaims
        const rawAuth: unknown = req.auth
        const sessionId = extractSessionId(req)
        const ip = getClientIp(req)
        const runWithReqCtx = (fn: () => void): void => {
            const existing = getRequestContext()
            const defaults = getDefaultRequestContext?.()
            requestContextStorage.run(
                {
                    ...existing,
                    ...(defaults?.agentHealing !== undefined && existing?.agentHealing === undefined
                        ? { agentHealing: defaults.agentHealing }
                        : {}),
                    ...(defaults?.hasProjectRegistry === true && existing?.hasProjectRegistry !== true
                        ? {
                              hasProjectRegistry: true,
                              projectRegistry: defaults.projectRegistry,
                          }
                        : {}),
                    networkTransport: existing?.networkTransport ?? defaults?.networkTransport ?? true,
                    ip,
                    ...(sessionId !== undefined && sessionId !== '' ? { sessionId } : {}),
                    ...(stateless && existing?.ephemeralSessionProject === undefined
                        ? { ephemeralSessionProject: {} }
                        : {}),
                },
                fn
            )
        }

        if (tokenClaims !== undefined && tokenClaims !== null) {
            runWithReqCtx(() => {
                propagateCtx(
                    { authenticated: true, claims: tokenClaims, scopes: tokenClaims.scopes },
                    next
                )
            })
        } else if (isRecord(rawAuth)) {
            const normalizedClaims = extractNormalizedAuthClaims(rawAuth)
            runWithReqCtx(() => {
                propagateCtx(
                    {
                        authenticated: true,
                        claims: normalizedClaims,
                        scopes: normalizedClaims.scopes,
                    },
                    next
                )
            })
        } else {
            runWithReqCtx(next)
        }
    }
}
