import { test as base, expect as baseExpect } from '@playwright/test'
import { parseTestParallelIndex } from './helpers.js'

export const test = base.extend({
    baseURL: async ({ baseURL: _ }, use, testInfo) => {
        const workerIndex = testInfo.parallelIndex ?? parseTestParallelIndex()
        await use(`http://localhost:${3105 + workerIndex}`)
    },
})

export const expect = baseExpect
