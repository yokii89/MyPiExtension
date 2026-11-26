// Unit tests launched from PiDesk must not inherit a live desktop connection.
// Host integration tests supply their own endpoint after this setup runs.
for (const key of Object.keys(process.env)) {
  if (/^(?:PIDESK|PI)_VIEW_/.test(key)) delete process.env[key];
}
