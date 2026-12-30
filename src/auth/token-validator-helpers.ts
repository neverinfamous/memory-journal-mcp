/**
 * Helper validators for TokenValidator configuration, URLs, and OAuth error mapping.
 */

import type { TokenValidationResult, TokenValidatorConfig } from './types.js'
import {
    InvalidTokenError,
    TokenExpiredError,
    InvalidSignatureError,
    AUTH_ERROR_CODES,
} from './errors.js'
import { isPrivateOrLoopbackAddress } from '../utils/network-safety.js'

export const DEFAULT_SUPPORTED_ALGORITHMS: readonly string[] = Object.freeze([
    'RS256',
    'RS384',
    'RS512',
    'ES256',
    'ES384',
    'ES512',
    'EdDSA',
])

const ALLOWED_ASYMMETRIC_ALGORITHMS = new Set<string>(DEFAULT_SUPPORTED_ALGORITHMS)

export interface ValidatedTokenValidatorConfig {
    jwksUri: string
    jwksUrl: URL
    jwksHost: string
    issuer: string
    issuerUrl: URL
    audience: string
    clockTolerance: number
    jwksCacheTtl: number
    algorithms: string[]
    allowPlaintextLoopback: boolean
}

function isLoopbackHost(host: string): boolean {
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
}

/**
 * Validate TokenValidator constructor options, enforcing asymmetric JWT algorithms,
 * finite non-negative TTL/clock-tolerance values, HTTPS (or loopback HTTP opt-in),
 * same-origin issuer/JWKS, and SSRF protections.
 */
export function validateTokenValidatorConfig(
    config: TokenValidatorConfig
): ValidatedTokenValidatorConfig {
    const rawClockTolerance = config.clockTolerance ?? 60
    if (!Number.isFinite(rawClockTolerance) || rawClockTolerance < 0) {
        throw new Error('TokenValidator clockTolerance must be a finite non-negative number')
    }
    const rawJwksCacheTtl = config.jwksCacheTtl ?? 3600
    if (!Number.isFinite(rawJwksCacheTtl) || rawJwksCacheTtl < 0) {
        throw new Error('TokenValidator jwksCacheTtl must be a finite non-negative number')
    }
    const candidateAlgorithms =
        config.algorithms !== undefined && config.algorithms.length > 0
            ? config.algorithms
            : [...DEFAULT_SUPPORTED_ALGORITHMS]
    for (const alg of candidateAlgorithms) {
        if (!ALLOWED_ASYMMETRIC_ALGORITHMS.has(alg)) {
            throw new Error(
                `Security Violation: Unsupported or unsafe JWT algorithm '${alg.slice(0, 32)}'. Only asymmetric algorithms are permitted.`
            )
        }
    }
    const allowPlaintextLoopback = config.allowPlaintextLoopback === true
    const issuerUrl = new URL(config.issuer)
    const jwksUrl = new URL(config.jwksUri)
    if (
        issuerUrl.username !== '' ||
        issuerUrl.password !== '' ||
        jwksUrl.username !== '' ||
        jwksUrl.password !== ''
    ) {
        throw new Error(
            'Security Violation: Issuer and JWKS URLs must not include embedded credentials'
        )
    }

    const isAllowedProtocol = (url: URL): boolean =>
        url.protocol === 'https:' ||
        (allowPlaintextLoopback && isLoopbackHost(url.hostname) && url.protocol === 'http:')

    if (!isAllowedProtocol(issuerUrl)) {
        throw new Error(`Security Violation: Issuer must use HTTPS protocol (got ${config.issuer})`)
    }
    if (!isAllowedProtocol(jwksUrl)) {
        throw new Error(
            `Security Violation: JWKS URI must use HTTPS protocol (got ${config.jwksUri})`
        )
    }
    if (issuerUrl.origin !== jwksUrl.origin) {
        throw new Error(
            `Security Violation: JWKS URI origin (${jwksUrl.origin}) does not match Issuer origin (${issuerUrl.origin})`
        )
    }
    if (!isLoopbackHost(issuerUrl.hostname) && isPrivateOrLoopbackAddress(issuerUrl.hostname)) {
        throw new Error(
            `Security Violation: SSRF Protection blocks private/loopback Issuer host (${issuerUrl.hostname})`
        )
    }
    if (!isLoopbackHost(jwksUrl.hostname) && isPrivateOrLoopbackAddress(jwksUrl.hostname)) {
        throw new Error(
            `Security Violation: SSRF Protection blocks private/loopback JWKS host (${jwksUrl.hostname})`
        )
    }

    return {
        jwksUri: config.jwksUri,
        jwksUrl,
        jwksHost: jwksUrl.hostname,
        issuer: config.issuer,
        issuerUrl,
        audience: config.audience,
        clockTolerance: rawClockTolerance,
        jwksCacheTtl: rawJwksCacheTtl,
        algorithms: [...candidateAlgorithms],
        allowPlaintextLoopback,
    }
}

/**
 * Convert a TokenValidationResult failure to the corresponding OAuth error subclass.
 */
export function mapTokenValidationResultToOAuthError(
    result: TokenValidationResult
): InvalidTokenError | TokenExpiredError | InvalidSignatureError {
    if (result.errorCode === AUTH_ERROR_CODES.TOKEN_EXPIRED) {
        return new TokenExpiredError()
    }
    if (result.errorCode === AUTH_ERROR_CODES.SIGNATURE_INVALID) {
        return new InvalidSignatureError()
    }
    return new InvalidTokenError(result.error)
}
