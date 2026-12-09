/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * LanguageServer message-handling tests (#7411 + #655 — Phase 1)
 *
 * Drives the server via a synthetic transport rather than real stdio
 * pipes — same code path, no Ende.command spawning needed.
 */

import { assertEquals, assertExists } from "@ende/assert";
import type { RpcMessage } from "./protocol.ts";
import { LanguageServer } from "./server.ts";

class FakeTransport {
  outgoing: RpcMessage[] = [];
  send(msg: RpcMessage): void {
    this.outgoing.push(msg);
  }
  received(method: string): RpcMessage[] {
    return this.outgoing.filter(m => "method" in m && m.method === method);
  }
}

async function newServer(): Promise<
  { srv: LanguageServer; tx: FakeTransport; }
> {
  const tx = new FakeTransport();
  const srv = new LanguageServer(m => tx.send(m));
  await srv.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { capabilities: {} }
  });
  await srv.handle({
    jsonrpc: "2.0",
    method: "initialized",
    params: {}
  });
  return { srv, tx };
}

Ende.test("LanguageServer - initialize returns capabilities", async () => {
  const tx = new FakeTransport();
  const srv = new LanguageServer(m => tx.send(m));
  await srv.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { capabilities: {} }
  });
  const responses = tx.outgoing.filter(
    m => "id" in m && m.id === 1 && "result" in m
  );
  assertEquals(responses.length, 1);
  const result = (responses[0] as { result: { capabilities: { textDocumentSync: number; }; }; })
    .result;
  // textDocumentSync.Full = 1
  assertEquals(result.capabilities.textDocumentSync, 1);
});

Ende.test("LanguageServer - didOpen with valid SDL publishes empty diagnostics", async () => {
  const { srv, tx } = await newServer();
  tx.outgoing.length = 0; // clear init responses
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///tmp/test.disc",
        languageId: "disc",
        version: 1,
        text: "module default { type T { required name: str; }; }"
      }
    }
  });

  const published = tx.received("textDocument/publishDiagnostics");
  assertEquals(published.length, 1);
  const params = (published[0] as { params: { uri: string; diagnostics: unknown[]; }; })
    .params;
  assertEquals(params.uri, "file:///tmp/test.disc");
  assertEquals(params.diagnostics.length, 0);
});

Ende.test("LanguageServer - didOpen with bad SDL publishes error diagnostics", async () => {
  const { srv, tx } = await newServer();
  tx.outgoing.length = 0;
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///tmp/bad.disc",
        languageId: "disc",
        version: 1,
        text: `module default {
          type X {
            annotation custom_undeclared := 'x';
          };
        }`
      }
    }
  });

  const published = tx.received("textDocument/publishDiagnostics");
  assertEquals(published.length, 1);
  const params = (published[0] as {
    params: {
      uri: string;
      diagnostics: { message: string; severity?: number; }[];
    };
  })
    .params;
  assertEquals(params.uri, "file:///tmp/bad.disc");
  assertExists(
    params.diagnostics.find(d => d.message.includes("custom_undeclared"))
  );
});

Ende.test("LanguageServer - didChange re-publishes diagnostics for new text", async () => {
  const { srv, tx } = await newServer();
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///tmp/x.disc",
        languageId: "disc",
        version: 1,
        text: "module default { type X { required name: str; }; }"
      }
    }
  });
  tx.outgoing.length = 0;

  // Replace with broken content
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didChange",
    params: {
      textDocument: { uri: "file:///tmp/x.disc", version: 2 },
      contentChanges: [{ text: "module default { type X { typo_here; }; }" }]
    }
  });

  const published = tx.received("textDocument/publishDiagnostics");
  assertEquals(published.length, 1);
  const diags = (published[0] as { params: { diagnostics: unknown[]; }; }).params.diagnostics;
  assertEquals(diags.length > 0, true, "expected diagnostics for broken doc");
});

Ende.test("LanguageServer - initialize advertises hover + completion capabilities", async () => {
  const tx = new FakeTransport();
  const srv = new LanguageServer(m => tx.send(m));
  await srv.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { capabilities: {} }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 1);
  const result = (r as { result: { capabilities: Record<string, unknown>; }; }).result;
  assertEquals(result.capabilities.hoverProvider, true);
  assertExists(result.capabilities.completionProvider);
});

Ende.test("LanguageServer - hover request returns markdown for known scalar", async () => {
  const { srv, tx } = await newServer();
  const text = `module default {
  type T {
    required name: str;
  };
}`;
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///a.disc",
        languageId: "disc",
        version: 1,
        text
      }
    }
  });
  tx.outgoing.length = 0;

  // Position over `str` (line 2, column 19 — `    required name: str;`)
  const strLineIdx = text.split("\n").findIndex(l => l.includes(": str"));
  const character = text.split("\n")[strLineIdx].indexOf("str");
  await srv.handle({
    jsonrpc: "2.0",
    id: 42,
    method: "textDocument/hover",
    params: {
      textDocument: { uri: "file:///a.disc" },
      position: { line: strLineIdx, character }
    }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 42);
  assertExists(r);
  const result = (r as { result: { contents: { value: string; }; } | null; }).result;
  assertExists(result);
  assertEquals(result!.contents.value.includes("str"), true);
});

Ende.test("LanguageServer - completion returns SDL keywords + scalars", async () => {
  const { srv, tx } = await newServer();
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///c.disc",
        languageId: "disc",
        version: 1,
        text: "module default {\n}"
      }
    }
  });
  tx.outgoing.length = 0;
  await srv.handle({
    jsonrpc: "2.0",
    id: 7,
    method: "textDocument/completion",
    params: {
      textDocument: { uri: "file:///c.disc" },
      position: { line: 1, character: 0 }
    }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 7);
  const result = (r as { result: { label: string; }[]; }).result;
  const labels = new Set(result.map(i => i.label));
  assertEquals(labels.has("type"), true);
  assertEquals(labels.has("str"), true);
});

Ende.test("LanguageServer - hover/completion on unknown document returns null/empty", async () => {
  const { srv, tx } = await newServer();
  tx.outgoing.length = 0;
  await srv.handle({
    jsonrpc: "2.0",
    id: 50,
    method: "textDocument/hover",
    params: {
      textDocument: { uri: "file:///nonexistent.disc" },
      position: { line: 0, character: 0 }
    }
  });
  const hover = tx.outgoing.find(m => "id" in m && m.id === 50);
  assertEquals((hover as { result: unknown; }).result, null);

  await srv.handle({
    jsonrpc: "2.0",
    id: 51,
    method: "textDocument/completion",
    params: {
      textDocument: { uri: "file:///nonexistent.disc" },
      position: { line: 0, character: 0 }
    }
  });
  const compl = tx.outgoing.find(m => "id" in m && m.id === 51);
  assertEquals(((compl as { result: unknown; }).result as unknown[]).length, 0);
});

Ende.test("LanguageServer - initialize advertises definition + documentSymbol capabilities", async () => {
  const tx = new FakeTransport();
  const srv = new LanguageServer(m => tx.send(m));
  await srv.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { capabilities: {} }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 1);
  const result = (r as { result: { capabilities: Record<string, unknown>; }; }).result;
  assertEquals(result.capabilities.definitionProvider, true);
  assertEquals(result.capabilities.documentSymbolProvider, true);
});

Ende.test("LanguageServer - definition jumps to declaration", async () => {
  const { srv, tx } = await newServer();
  const text = `module default {
  type User {
    required name: str;
  };

  type Post {
    required link author -> User;
  };
}`;
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///d.disc",
        languageId: "disc",
        version: 1,
        text
      }
    }
  });
  tx.outgoing.length = 0;

  // Position over the second `User` (the reference)
  const lines = text.split("\n");
  const refLine = lines.findIndex(l => l.includes("-> User"));
  const character = lines[refLine].indexOf("User");

  await srv.handle({
    jsonrpc: "2.0",
    id: 33,
    method: "textDocument/definition",
    params: {
      textDocument: { uri: "file:///d.disc" },
      position: { line: refLine, character }
    }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 33);
  assertExists(r);
  const result = (r as {
    result: { uri: string; range: { start: { line: number; }; }; } | null;
  })
    .result;
  assertExists(result);
  assertEquals(result!.uri, "file:///d.disc");
  // Declaration is on the line containing `type User`
  const declLine = lines.findIndex(l => l.includes("type User"));
  assertEquals(result!.range.start.line, declLine);
});

Ende.test("LanguageServer - documentSymbol returns the file outline", async () => {
  const { srv, tx } = await newServer();
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///s.disc",
        languageId: "disc",
        version: 1,
        text: `module default {
  type User {
    required name: str;
    multi link posts -> Post;
  };

  type Post {
    required title: str;
  };
}`
      }
    }
  });
  tx.outgoing.length = 0;

  await srv.handle({
    jsonrpc: "2.0",
    id: 44,
    method: "textDocument/documentSymbol",
    params: { textDocument: { uri: "file:///s.disc" } }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 44);
  const result = (r as { result: { name: string; children?: { name: string; }[]; }[]; }).result;
  const names = result.map(s => s.name).sort();
  assertEquals(names, ["Post", "User"]);
  const user = result.find(s => s.name === "User")!;
  const childNames = (user.children ?? []).map(c => c.name).sort();
  assertEquals(childNames, ["name", "posts"]);
});

Ende.test("LanguageServer - initialize advertises references + rename capabilities", async () => {
  const tx = new FakeTransport();
  const srv = new LanguageServer(m => tx.send(m));
  await srv.handle({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { capabilities: {} }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 1);
  const result = (r as { result: { capabilities: Record<string, unknown>; }; }).result;
  assertEquals(result.capabilities.referencesProvider, true);
  assertEquals(
    (result.capabilities.renameProvider as { prepareProvider: boolean; })
      .prepareProvider,
    true
  );
});

Ende.test("LanguageServer - references returns all use sites of a type", async () => {
  const { srv, tx } = await newServer();
  const text = `module default {
  type User { required name: str; };
  type Post { required link author -> User; };
}`;
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///r.disc",
        languageId: "disc",
        version: 1,
        text
      }
    }
  });
  tx.outgoing.length = 0;

  const lines = text.split("\n");
  const declLine = lines.findIndex(l => l.includes("type User"));
  const character = lines[declLine].indexOf("User");

  await srv.handle({
    jsonrpc: "2.0",
    id: 60,
    method: "textDocument/references",
    params: {
      textDocument: { uri: "file:///r.disc" },
      position: { line: declLine, character },
      context: { includeDeclaration: true }
    }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 60);
  const result = (r as { result: { uri: string; }[]; }).result;
  assertEquals(result.length, 2);
});

Ende.test("LanguageServer - rename emits a WorkspaceEdit with one TextEdit per occurrence", async () => {
  const { srv, tx } = await newServer();
  const text = `module default {
  type User { required name: str; };
  type Post { required link author -> User; };
}`;
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///rn.disc",
        languageId: "disc",
        version: 1,
        text
      }
    }
  });
  tx.outgoing.length = 0;

  const lines = text.split("\n");
  const declLine = lines.findIndex(l => l.includes("type User"));
  const character = lines[declLine].indexOf("User");

  await srv.handle({
    jsonrpc: "2.0",
    id: 70,
    method: "textDocument/rename",
    params: {
      textDocument: { uri: "file:///rn.disc" },
      position: { line: declLine, character },
      newName: "Member"
    }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 70);
  const result = (r as { result: { changes: Record<string, { newText: string; }[]>; } | null; })
    .result;
  assertExists(result);
  const edits = result!.changes["file:///rn.disc"];
  assertEquals(edits.length, 2);
  for (const e of edits) {
    assertEquals(e.newText, "Member");
  }
});

// =====================================================================
// Phase 8b — .disc formatting
// =====================================================================

Ende.test("LanguageServer - formatting on .disc emits a re-indent TextEdit", async () => {
  const { srv, tx } = await newServer();
  const text = `module default {
type User {
required name: str;
};
}`;
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///fmt.disc",
        languageId: "disc",
        version: 1,
        text
      }
    }
  });
  tx.outgoing.length = 0;

  await srv.handle({
    jsonrpc: "2.0",
    id: 75,
    method: "textDocument/formatting",
    params: {
      textDocument: { uri: "file:///fmt.disc" },
      options: { tabSize: 2, insertSpaces: true }
    }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 75);
  const result = (r as { result: { newText: string; }[]; }).result;
  assertEquals(result.length, 1);
  // Properly re-indented output.
  assertEquals(
    result[0].newText.includes("  type User"),
    true,
    "formatted output must indent `type User` 2 spaces"
  );
  assertEquals(
    result[0].newText.includes("    required name"),
    true,
    "formatted output must indent property 4 spaces"
  );
});

Ende.test("LanguageServer - formatting on a TS host file is a no-op", async () => {
  const { srv, tx } = await newServer();
  const text = "const q = eql`select User`;";
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///app.ts",
        languageId: "typescript",
        version: 1,
        text
      }
    }
  });
  tx.outgoing.length = 0;
  await srv.handle({
    jsonrpc: "2.0",
    id: 76,
    method: "textDocument/formatting",
    params: {
      textDocument: { uri: "file:///app.ts" },
      options: { tabSize: 2, insertSpaces: true }
    }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 76);
  // Non-.disc URIs return [] so the host formatter (deno fmt /
  // prettier) keeps ownership.
  assertEquals((r as { result: unknown[]; }).result.length, 0);
});

Ende.test("LanguageServer - initialize advertises documentFormattingProvider capability", async () => {
  const { srv, tx } = await newServer();
  tx.outgoing.length = 0;
  await srv.handle({
    jsonrpc: "2.0",
    id: 77,
    method: "initialize",
    params: {}
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 77);
  const result = (r as {
    result: { capabilities: { documentFormattingProvider?: boolean; }; };
  })
    .result;
  assertEquals(result.capabilities.documentFormattingProvider, true);
});

// =====================================================================
// Phase 6 — embedded EdgeQL hover/completion routed by URI
// =====================================================================

Ende.test("LanguageServer - hover on a TS host file routes through embedded-EdgeQL provider", async () => {
  const { srv, tx } = await newServer();
  const text = "const q = eql`select User`;";
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///app.ts",
        languageId: "typescript",
        version: 1,
        text
      }
    }
  });
  tx.outgoing.length = 0;
  // Cursor on `select` (column 16 — content starts at 14, `s` at 14, `e` at 15, `l` at 16).
  await srv.handle({
    jsonrpc: "2.0",
    id: 80,
    method: "textDocument/hover",
    params: {
      textDocument: { uri: "file:///app.ts" },
      position: { line: 0, character: 16 }
    }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 80);
  const result = (r as { result: { contents: { value: string; }; } | null; }).result;
  assertExists(result);
  // Embedded-EdgeQL hover labels the keyword as such — the SDL hover
  // provider would never produce this string.
  assertEquals(result!.contents.value.includes("EdgeQL keyword"), true);
});

Ende.test("LanguageServer - completion on a TS host file outside any eql tag returns empty", async () => {
  const { srv, tx } = await newServer();
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///plain.ts",
        languageId: "typescript",
        version: 1,
        text: "const x = 1;"
      }
    }
  });
  tx.outgoing.length = 0;
  await srv.handle({
    jsonrpc: "2.0",
    id: 81,
    method: "textDocument/completion",
    params: {
      textDocument: { uri: "file:///plain.ts" },
      position: { line: 0, character: 6 }
    }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 81);
  const result = (r as { result: unknown[]; }).result;
  // Outside any embedded query in a TS host file, completion is empty —
  // we don't surface SDL keywords inside plain TypeScript.
  assertEquals(result.length, 0);
});

Ende.test("LanguageServer - completion inside an eql tag returns EdgeQL keywords", async () => {
  const { srv, tx } = await newServer();
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///app.ts",
        languageId: "typescript",
        version: 1,
        text: "const q = eql`select User`;"
      }
    }
  });
  tx.outgoing.length = 0;
  await srv.handle({
    jsonrpc: "2.0",
    id: 82,
    method: "textDocument/completion",
    params: {
      textDocument: { uri: "file:///app.ts" },
      position: { line: 0, character: 16 }
    }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 82);
  const result = (r as { result: { label: string; }[]; }).result;
  const labels = new Set(result.map(i => i.label));
  assertEquals(labels.has("select"), true);
  assertEquals(labels.has("filter"), true);
  // SDL-only keywords (deliberately omitted from EdgeQL completion).
  assertEquals(labels.has("link"), false);
});

// =====================================================================
// Phase 7 — cross-file SDL resolution (open .disc + open .ts host)
// =====================================================================

Ende.test("LanguageServer - hover on a TS host file resolves user-defined types from an open .disc", async () => {
  const { srv, tx } = await newServer();
  // Open the SDL first so the server's docs map has both files.
  const sdl = "module default { type Article { required title: str; } }";
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///dbschema/default.disc",
        languageId: "disc",
        version: 1,
        text: sdl
      }
    }
  });
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///app.ts",
        languageId: "typescript",
        version: 1,
        text: "const q = eql`select Article`;"
      }
    }
  });
  tx.outgoing.length = 0;
  // Cursor on `Article` (column 21..28).
  await srv.handle({
    jsonrpc: "2.0",
    id: 90,
    method: "textDocument/hover",
    params: {
      textDocument: { uri: "file:///app.ts" },
      position: { line: 0, character: 22 }
    }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 90);
  const result = (r as { result: { contents: { value: string; }; } | null; }).result;
  assertExists(result);
  assertEquals(result!.contents.value.includes("**Article**"), true);
});

Ende.test("LanguageServer - definition on a TS host file jumps into the .disc declaration", async () => {
  const { srv, tx } = await newServer();
  const sdl = "module default {\n  type Article {\n    required title: str;\n  }\n}";
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///dbschema/default.disc",
        languageId: "disc",
        version: 1,
        text: sdl
      }
    }
  });
  await srv.handle({
    jsonrpc: "2.0",
    method: "textDocument/didOpen",
    params: {
      textDocument: {
        uri: "file:///app.ts",
        languageId: "typescript",
        version: 1,
        text: "const q = eql`select Article`;"
      }
    }
  });
  tx.outgoing.length = 0;
  await srv.handle({
    jsonrpc: "2.0",
    id: 91,
    method: "textDocument/definition",
    params: {
      textDocument: { uri: "file:///app.ts" },
      position: { line: 0, character: 22 }
    }
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 91);
  const result = (r as {
    result: { uri: string; range: { start: { line: number; }; }; } | null;
  })
    .result;
  assertExists(result);
  assertEquals(result!.uri, "file:///dbschema/default.disc");
  // `type Article` lives on line 1 (0-indexed) of the SDL.
  assertEquals(result!.range.start.line, 1);
});

Ende.test("LanguageServer - shutdown returns null result", async () => {
  const { srv, tx } = await newServer();
  tx.outgoing.length = 0;
  await srv.handle({
    jsonrpc: "2.0",
    id: 99,
    method: "shutdown"
  });
  const r = tx.outgoing.find(m => "id" in m && m.id === 99);
  assertExists(r);
  assertEquals((r as { result: unknown; }).result, null);
});
