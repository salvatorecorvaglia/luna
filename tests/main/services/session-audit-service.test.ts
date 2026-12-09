import { describe, expect, it } from 'vitest';
import { sessionAuditService } from '../../../src/main/services/session-audit-service';

describe('SessionAuditService.formatAuditLog', () => {
  it('escapes the session title and transcript in HTML', () => {
    const content = sessionAuditService.formatAuditLog({
      sessionId: 'session-1',
      sessionTitle: '<script>alert(1)</script>',
      bufferText: 'hello & <world>',
      format: 'html',
    });
    expect(content).not.toContain('<script>alert(1)</script>');
    expect(content).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    // Buffer escaping (already correct before this fix) must still hold.
    expect(content).toContain('hello &amp; &lt;world&gt;');
  });
});
