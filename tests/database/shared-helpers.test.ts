/**
 * Shared Entry Helpers Unit Tests
 *
 * Tests for rowToObject from
 * src/database/sqlite-adapter/entries/shared.ts
 */

import { describe, it, expect } from 'vitest'
import { rowToObject } from '../../src/database/sqlite-adapter/entries/shared.js'

describe('shared entry helpers', () => {
    describe('rowToObject', () => {
        it('should return undefined for null', () => {
            expect(rowToObject(null)).toBeUndefined()
        })

        it('should return undefined for undefined', () => {
            expect(rowToObject(undefined)).toBeUndefined()
        })

        it('should return undefined for non-object types', () => {
            expect(rowToObject(42)).toBeUndefined()
            expect(rowToObject('string')).toBeUndefined()
            expect(rowToObject(true)).toBeUndefined()
        })

        it('should return the object for valid objects', () => {
            const obj = { id: 1, name: 'test' }
            expect(rowToObject(obj)).toBe(obj)
        })

        it('should handle empty objects', () => {
            const obj = {}
            expect(rowToObject(obj)).toBe(obj)
        })
    })
})
