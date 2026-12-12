// Test workers start in the same locale on every host. Individual i18n tests
// can still replace navigator to exercise automatic Chinese detection.
Object.defineProperty(globalThis, 'navigator', {
  configurable: true,
  value: { language: 'en-US', languages: ['en-US'], userAgent: 'Node.js' },
})
