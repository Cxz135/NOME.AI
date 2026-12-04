import '@testing-library/jest-dom/vitest'
import { afterEach } from 'vitest'
import { cleanup } from '@testing-library/react'

Object.defineProperty(window, 'scrollTo', { value: () => {}, writable: true })

// Node 24 may install an experimental global localStorage getter that masks
// JSDOM's storage unless a file is configured. Keep a Storage-compatible
// in-memory instance so existing Storage.prototype spies still observe writes.
{
  const values = new Map()
  const storage = Object.create(Storage.prototype)
  Object.defineProperties(Storage.prototype, {
    clear: { configurable: true, value() { values.clear() } },
    getItem: { configurable: true, value(key) { return values.has(String(key)) ? values.get(String(key)) : null } },
    key: { configurable: true, value(index) { return [...values.keys()][index] ?? null } },
    removeItem: { configurable: true, value(key) { values.delete(String(key)) } },
    setItem: { configurable: true, value(key, value) { values.set(String(key), String(value)) } },
    length: { configurable: true, get() { return values.size } },
  })
  Object.defineProperty(window, 'localStorage', { configurable: true, value: storage })
}

afterEach(() => {
  cleanup()
  window.localStorage.clear()
})
