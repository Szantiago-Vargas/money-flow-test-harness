/**
 * Foreign-server detection, run before the E2E suite.
 *
 * Playwright's webServer (with reuseExistingServer locally) happily reuses
 * whatever already listens on the configured port — including a completely
 * different local project. That turns a port clash into a baffling
 * "UNKNOWN_ERROR" deep inside a test. Instead, probe both ports and fail
 * immediately, naming the port, unless the response proves it is really
 * this harness:
 *   - API (3100): GET a nonexistent auction with a dummy X-Test-Run-Id
 *     must answer the API's stable 404 shape { error: { code: 'NOT_FOUND' } }.
 *   - UI (5173): GET / must be the Vite index page containing #root.
 */
export default async function globalSetup(): Promise<void> {
  const problems: string[] = [];

  try {
    const res = await fetch('http://localhost:3100/auctions/00000000-0000-4000-8000-000000000000', {
      headers: { 'x-test-run-id': 'e2e-global-probe' },
    });
    const body = (await res.json().catch(() => null)) as {
      error?: { code?: string };
    } | null;
    if (res.status !== 404 || body?.error?.code !== 'NOT_FOUND') {
      problems.push(
        `port 3100: expected this harness API (404 NOT_FOUND envelope), got HTTP ${res.status} — a foreign server is probably listening there. Stop it or change the API port (PORT/dev:api).`,
      );
    }
  } catch (error) {
    problems.push(
      `port 3100: harness API unreachable (${String(error)}). Is PostgreSQL up (npm run db:up) and migrated (npm run db:migrate)?`,
    );
  }

  try {
    const res = await fetch('http://localhost:5173/');
    const text = await res.text();
    if (res.status !== 200 || !text.includes('id="root"')) {
      problems.push(
        `port 5173: expected the harness Vite UI (index page with #root), got HTTP ${res.status} — a foreign server is probably listening there. Stop it or change the UI port.`,
      );
    }
  } catch (error) {
    problems.push(`port 5173: harness UI unreachable (${String(error)}).`);
  }

  if (problems.length > 0) {
    throw new Error(
      `E2E global setup detected a problem with the servers it expects:\n- ${problems.join('\n- ')}`,
    );
  }
}
