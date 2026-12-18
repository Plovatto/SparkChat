module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true, viaOnly: { dependencyTypesNot: ['type-only', 'dynamic-import'] } },
    },
    {
      name: 'no-orphans',
      severity: 'error',
      from: {
        orphan: true,
        pathNot: ['\\.d\\.ts$', '\\.test\\.(ts|tsx|mjs)$', '^src/test/', '^src/main\\.tsx$', '^src/entry-server\\.tsx$', '^src/features/pwa/sw/sw-entry\\.ts$', '\\.css$', '\\.json$'],
      },
      to: {},
    },
    {
      name: 'feature-through-index',
      comment: 'A feature imports another feature only through its index.ts.',
      severity: 'error',
      from: { path: '^src/features/([^/]+)/', pathNot: '\\.test\\.(ts|tsx)$' },
      to: { path: '^src/features/([^/]+)/(?!index\\.ts$)', pathNot: '^src/features/$1/' },
    },
    {
      name: 'shared-code-stays-generic',
      comment: 'Shared folders never import a feature.',
      severity: 'error',
      from: { path: '^src/(lib|config|constants)/', pathNot: '\\.test\\.(ts|tsx)$' },
      to: { path: '^src/features/', dependencyTypesNot: ['type-only'] },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '^(dist|app|coverage|node_modules|call-lab)/' },
    tsPreCompilationDeps: true,
    tsConfig: { fileName: 'tsconfig.app.json' },
    enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['import', 'require', 'browser', 'default'], extensions: ['.ts', '.tsx', '.js', '.mjs'] },
  },
};
