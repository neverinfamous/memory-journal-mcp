declare global {
    interface ErrorConstructor {
        isError(value: unknown): value is Error
    }
}

export {}
