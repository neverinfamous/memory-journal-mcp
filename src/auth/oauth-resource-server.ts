/**
 * memory-journal-mcp — OAuth Protected Resource Server (RFC 9728)
 *
 * Implements the OAuth 2.0 Protected Resource Metadata endpoint
 * as specified in RFC 9728.
 *
 * @see https://datatracker.ietf.org/doc/html/rfc9728
 */

import type { RequestHandler } from 'express'
import type { ProtectedResourceMetadata, ResourceServerConfig } from './types.js'
import { isValidScope, SUPPORTED_SCOPES } from './scopes.js'
import { logger } from '../utils/logger.js'
import { DEFAULT_SUPPORTED_ALGORITHMS } from './token-validator.js'

// Printable US-ASCII minus quotes/backslashes per RFC 6750 §3 (prevents CWE-113 & Node ERR_INVALID_CHAR)
const STRIP_HEADER_VALUE_RE = /[^\x20-\x7e]+|["\\]+/g

function sanitizeDescMatch(match: string): string {
    const first = match.charCodeAt(0)
    return first === 34 || first === 92 ? '' : ' '
}

/**
 * OAuth 2.0 Protected Resource Server
 *
 * Provides Protected Resource Metadata (RFC 9728) for MCP authorization.
 */
export class OAuthResourceServer {
    private readonly config: Required<ResourceServerConfig>
    private readonly bearerRealmPart: string
    private metadata: ProtectedResourceMetadata | null = null

    constructor(config: ResourceServerConfig) {
        this.config = {
            resource: config.resource,
            authorizationServers: config.authorizationServers,
            scopesSupported:
                config.scopesSupported.length > 0 ? config.scopesSupported : [...SUPPORTED_SCOPES],
            bearerMethodsSupported: config.bearerMethodsSupported ?? ['header'],
        }
        const safeResource = this.config.resource.replace(STRIP_HEADER_VALUE_RE, '')
        this.bearerRealmPart = `Bearer realm="${safeResource}"`

        logger.info(`OAuth Resource Server initialized for: ${this.config.resource}`, {
            module: 'AUTH',
            operation: 'init',
        })
    }

    /**
     * Get the Protected Resource Metadata document
     *
     * @returns RFC 9728 compliant metadata
     */
    getMetadata(): ProtectedResourceMetadata {
        this.metadata ??= this.buildMetadata()
        return this.metadata
    }

    private buildMetadata(): ProtectedResourceMetadata {
        return {
            resource: this.config.resource,
            authorization_servers: this.config.authorizationServers,
            scopes_supported: this.config.scopesSupported,
            bearer_methods_supported: this.config.bearerMethodsSupported,
            resource_documentation: `${this.config.resource.replace(/\/+$/, '')}/docs`,
            resource_signing_alg_values_supported: [...DEFAULT_SUPPORTED_ALGORITHMS],
        }
    }

    /**
     * Get Express request handler for the metadata endpoint
     *
     * Serves: GET /.well-known/oauth-protected-resource
     */
    getMetadataHandler(): RequestHandler {
        return (_req, res) => {
            const metadata = this.getMetadata()

            res.setHeader('Content-Type', 'application/oauth-protected-resource-metadata+json')
            res.setHeader('Cache-Control', 'public, max-age=3600')
            res.json(metadata)

            logger.info('Protected Resource Metadata served', {
                module: 'AUTH',
                operation: 'metadata-served',
            })
        }
    }

    /**
     * Generate WWW-Authenticate header for 401 responses
     *
     * @param error - Error type for the header
     * @param errorDescription - Human-readable error description
     * @returns WWW-Authenticate header value
     */
    getWWWAuthenticateHeader(error?: string, errorDescription?: string): string {
        const parts = [this.bearerRealmPart]

        if (error) {
            const safeError = error.replace(STRIP_HEADER_VALUE_RE, '').trim()
            if (safeError.length > 0) {
                parts.push(`error="${safeError}"`)
            }
        }

        if (errorDescription) {
            const safeDescription = errorDescription
                .slice(0, 1024)
                .replace(STRIP_HEADER_VALUE_RE, sanitizeDescMatch)
                .trim()
                .substring(0, 200)
                .trimEnd()
            if (safeDescription.length > 0) {
                parts.push(`error_description="${safeDescription}"`)
            }
        }

        return parts.join(', ')
    }

    /**
     * Get the resource URI
     */
    getResourceUri(): string {
        return this.config.resource
    }

    /**
     * Get the authorization servers
     */
    getAuthorizationServers(): string[] {
        return [...this.config.authorizationServers]
    }

    /**
     * Get supported scopes
     */
    getSupportedScopes(): string[] {
        return [...this.config.scopesSupported]
    }

    /**
     * Check if a scope is supported by this resource server.
     */
    isScopeSupported(scope: string): boolean {
        if (isValidScope(scope)) {
            return true
        }

        if (this.config.scopesSupported.includes(scope)) {
            return true
        }

        return false
    }

    /**
     * Get the well-known metadata endpoint path
     */
    getWellKnownPath(): string {
        return '/.well-known/oauth-protected-resource'
    }

    /**
     * Clear cached metadata (useful when configuration changes)
     */
    clearCache(): void {
        this.metadata = null
    }
}

/**
 * Create an OAuth Resource Server instance
 */
export function createOAuthResourceServer(config: ResourceServerConfig): OAuthResourceServer {
    return new OAuthResourceServer(config)
}
