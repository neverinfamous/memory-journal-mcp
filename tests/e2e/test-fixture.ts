import { test as base, expect as baseExpect } from '@playwright/test'
import { DEFAULT_PORT, parseTestParallelIndex } from './helpers.js'

export const test = base.extend({
    baseURL: async ({ baseURL: _ }, use, testInfo) => {
        const workerIndex = testInfo.parallelIndex ?? parseTestParallelIndex()
        await use(`http://localhost:${String(DEFAULT_PORT + workerIndex)}`)
    },
})

export const expect = baseExpect
