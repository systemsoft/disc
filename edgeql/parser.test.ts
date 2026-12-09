/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * Tests for EdgeQL Parser
 */

import { assertEquals, assertThrows } from "@ende/assert";
import { SyntaxError } from "../lib/errors.ts";
import { EdgeQLAnalyzer } from "./analyzer.ts";
import type { Expression, SelectQuery } from "./ast.ts";
import { EdgeQLLexer } from "./lexer.ts";
import { EdgeQLParser } from "./parser.ts";
import { TokenType } from "./tokens.ts";

Ende.test("EdgeQL Parser - Simple SELECT", () => {
  const source = `SELECT User`;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.expr.kind, "TypeName");
    if (ast.expr.kind === "TypeName") {
      assertEquals(ast.expr.name.parts[0], "User");
    }
  }
});

Ende.test("EdgeQL Parser - SELECT with Shape", () => {
  const source = `
    SELECT User {
      name,
      email,
      createdAt
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.shape?.elements.length, 3);
    assertEquals(ast.shape?.elements[0].expr.kind, "Identifier");
  }
});

Ende.test("EdgeQL Parser - SELECT with Nested Shape", () => {
  const source = `
    SELECT User {
      name,
      posts: {
        title,
        body
      }
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.shape?.elements.length, 2);
    const postsElement = ast.shape?.elements[1];
    assertEquals(postsElement?.shape?.elements.length, 2);
  }
});

Ende.test("EdgeQL Parser - link sub-shape with ORDER BY", () => {
  const source = `
    SELECT User {
      name,
      posts: {
        title
      } order by .created desc then .title
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    const postsElement = ast.shape?.elements[1];
    assertEquals(postsElement?.shape?.elements.length, 1);
    // The trailing `order by` attaches to the link element, not the query.
    assertEquals(postsElement?.orderBy?.length, 2);
    assertEquals(postsElement?.orderBy?.[0].direction, "DESC");
    assertEquals(postsElement?.orderBy?.[1].direction, undefined);
    // The query itself carries no top-level order.
    assertEquals(ast.orderBy, undefined);
  }
});

Ende.test("EdgeQL Parser - SELECT with FILTER", () => {
  const source = `
    SELECT User {
      name,
      email
    }
    FILTER .active = true
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.filter?.kind, "BinaryOp");
    if (ast.filter?.kind === "BinaryOp") {
      assertEquals(ast.filter.op, "=");
    }
  }
});

Ende.test("EdgeQL Parser - SELECT with ORDER BY and LIMIT", () => {
  const source = `
    SELECT User {
      name
    }
    ORDER BY .createdAt DESC
    LIMIT 10
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.orderBy?.length, 1);
    assertEquals(ast.orderBy?.[0].direction, "DESC");
    assertEquals(ast.limit?.kind, "Literal");
  }
});

Ende.test("EdgeQL Parser - Computed Properties", () => {
  const source = `
    SELECT User {
      name,
      full_name := .first_name ++ ' ' ++ .last_name,
      post_count := count(.posts)
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    const fullNameElement = ast.shape?.elements[1];
    assertEquals(fullNameElement?.computable, true);
    assertEquals(fullNameElement?.name?.name, "full_name");
  }
});

Ende.test("EdgeQL Parser - INSERT Query", () => {
  const source = `
    INSERT User {
      name := "Ada",
      email := "ada@example.com"
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "InsertQuery");
  if (ast.kind === "InsertQuery") {
    assertEquals(ast.type.name.parts[0], "User");
    assertEquals(ast.shape.elements.length, 2);
  }
});

Ende.test("EdgeQL Parser - INSERT with UNLESS CONFLICT", () => {
  const source = `
    INSERT User {
      name := "Billie",
      email := "billie@example.com"
    }
    UNLESS CONFLICT ON .email
    ELSE (
      UPDATE User SET { name := "Billie" }
    )
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "InsertQuery");
  if (ast.kind === "InsertQuery") {
    assertEquals(ast.unless?.kind, "ConflictClause");
    assertEquals(ast.unless?.on?.kind, "Path");
  }
});

Ende.test("EdgeQL Parser - UPDATE Query", () => {
  const source = `
    UPDATE User
    FILTER .id = <uuid>$userId
    SET {
      name := $new_name,
      updatedAt := datetime_current()
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "UpdateQuery");
  if (ast.kind === "UpdateQuery") {
    assertEquals(ast.type.name.parts[0], "User");
    assertEquals(ast.filter?.kind, "BinaryOp");
    assertEquals(ast.shape.elements.length, 2);
  }
});

Ende.test("EdgeQL Parser - UPDATE set := defaults operator", () => {
  const source = `
    UPDATE User
    SET {
      name := <str>$n
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "UpdateQuery");
  if (ast.kind === "UpdateQuery") {
    const nameElement = ast.shape.elements[0];
    assertEquals(nameElement.name?.name, "name");
    assertEquals(nameElement.operator, ":=");
  }
});

Ende.test("EdgeQL Parser - UPDATE set += operator", () => {
  const source = `
    UPDATE Channel
    FILTER .id = <uuid>$id
    SET {
      tags += (SELECT Tag FILTER .id = <uuid>$t)
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "UpdateQuery");
  if (ast.kind === "UpdateQuery") {
    const tagsElement = ast.shape.elements[0];
    assertEquals(tagsElement.name?.name, "tags");
    assertEquals(tagsElement.operator, "+=");
  }
});

Ende.test("EdgeQL Parser - UPDATE set -= operator", () => {
  const source = `
    UPDATE Channel
    FILTER .id = <uuid>$id
    SET {
      tags -= (SELECT Tag FILTER .id = <uuid>$t)
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "UpdateQuery");
  if (ast.kind === "UpdateQuery") {
    const tagsElement = ast.shape.elements[0];
    assertEquals(tagsElement.name?.name, "tags");
    assertEquals(tagsElement.operator, "-=");
  }
});

Ende.test("EdgeQL Parser - INSERT shape element defaults to := operator", () => {
  const source = `
    INSERT User {
      name := <str>$n
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "InsertQuery");
  if (ast.kind === "InsertQuery") {
    const nameElement = ast.shape?.elements[0];
    assertEquals(nameElement?.name?.name, "name");
    assertEquals(nameElement?.operator, ":=");
  }
});

Ende.test("EdgeQL Parser - DELETE Query", () => {
  const source = `
    DELETE User
    FILTER .email = "old@example.com"
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "DeleteQuery");
  if (ast.kind === "DeleteQuery") {
    assertEquals(ast.type.name.parts[0], "User");
    assertEquals(ast.filter?.kind, "BinaryOp");
  }
});

Ende.test("EdgeQL Parser - FOR Query", () => {
  const source = `
    FOR name IN {"Ada", "Billie", "Cher"}
    UNION (
      INSERT User { name := name }
    )
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "ForQuery");
  if (ast.kind === "ForQuery") {
    assertEquals(ast.variable.name, "name");
    assertEquals(ast.iterator.kind, "SetExpr");
    assertEquals(ast.body.kind, "InsertQuery");
  }
});

Ende.test("EdgeQL Parser - WITH Block", () => {
  const source = `
    WITH
      active_users := (SELECT User FILTER .active = true),
      total := count(active_users)
    SELECT active_users { name }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "WithBlock");
  if (ast.kind === "WithBlock") {
    assertEquals(ast.bindings.length, 2);
    assertEquals(ast.bindings[0].name.name, "active_users");
    assertEquals(ast.body.kind, "SelectQuery");
  }
});

Ende.test("EdgeQL Parser - Path Expressions", () => {
  const source = `
    SELECT User.posts.title
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery" && ast.expr.kind === "Path") {
    assertEquals(ast.expr.steps.length, 3);
    assertEquals(ast.expr.steps[0].name, "User");
    assertEquals(ast.expr.steps[1].name, "posts");
    assertEquals(ast.expr.steps[2].name, "title");
  }
});

Ende.test("EdgeQL Parser - Backward Links", () => {
  const source = `
    SELECT Issue {
      title,
      owner := .<owner[IS User] { name }
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    const ownerElement = ast.shape?.elements[1];
    if (ownerElement?.expr.kind === "Path") {
      assertEquals(ownerElement.expr.steps[0].type, "backlink");
    }
  }
});

Ende.test("EdgeQL Parser - Type Cast", () => {
  const source = `
    SELECT <str>42
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery" && ast.expr.kind === "TypeCast") {
    assertEquals(ast.expr.type.name.parts[0], "str");
    assertEquals(ast.expr.expr.kind, "Literal");
  }
});

Ende.test("EdgeQL Parser - Function Calls", () => {
  const source = `
    SELECT count(User)
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery" && ast.expr.kind === "FunctionCall") {
    assertEquals(ast.expr.name.parts[0], "count");
    assertEquals(ast.expr.args.length, 1);
  }
});

Ende.test("EdgeQL Parser - Set Operations", () => {
  const source = `
    SELECT User FILTER .role = "admin"
    UNION
    SELECT User FILTER .role = "moderator"
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    // The UNION becomes part of the expression
    assertEquals(ast.expr.kind, "BinaryOp");
    if (ast.expr.kind === "BinaryOp") {
      assertEquals(ast.expr.op, "UNION");
    }
  }
});

Ende.test("EdgeQL Parser - the right operand of a union may be any expression", () => {
  // The select of each operand: [left, right] of the union.
  const operands = (source: string): (SelectQuery | undefined)[] => {
    const ast = new EdgeQLParser(source).parse();
    const union = ast.kind === "SelectQuery" && ast.expr.kind === "BinaryOp" && ast.expr.op === "UNION" ? ast.expr : undefined;
    return [union?.left, union?.right].map(side => side?.kind === "Subquery" && side.query.kind === "SelectQuery" ? side.query : undefined);
  };

  assertEquals(operands("select {1} union {2}").map(select => select?.expr.kind), ["SetExpr", "SetExpr"]);
  assertEquals(operands("select 1 union 2.5").map(select => select?.expr.kind), ["Literal", "Literal"]);
  assertEquals(operands("select (select User) union (select User)")[1]?.expr.kind, "Subquery");
  const [, shaped] = operands("select User { name } union User { name }");
  assertEquals([shaped?.expr.kind, shaped?.shape?.elements.length], ["TypeName", 1]);
});

Ende.test("EdgeQL Parser - Conditional Expression", () => {
  const source = `
    SELECT User {
      name,
      status := "active" IF .active ELSE "inactive"
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    const statusElement = ast.shape?.elements[1];
    if (statusElement?.expr.kind === "IfElse") {
      assertEquals(statusElement.expr.condition.kind, "Path");
    }
  }
});

Ende.test("EdgeQL Parser - Complex Filter", () => {
  const source = `
    SELECT User
    FILTER .age >= 18 AND .email LIKE "%@example.com"
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery" && ast.filter?.kind === "BinaryOp") {
    assertEquals(ast.filter.op, "AND");
    if (ast.filter.left.kind === "BinaryOp") {
      assertEquals(ast.filter.left.op, ">=");
    }
    if (ast.filter.right.kind === "BinaryOp") {
      assertEquals(ast.filter.right.op, "LIKE");
    }
  }
});

Ende.test("EdgeQL Parser - Array and Set Literals", () => {
  const source = `
    SELECT {1, 2, 3}
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery" && ast.expr.kind === "SetExpr") {
    assertEquals(ast.expr.elements.length, 3);
  }
});

Ende.test("EdgeQL Parser - Tuple Expression", () => {
  const source = `
    SELECT ("Ada", 25, true)
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery" && ast.expr.kind === "TupleExpr") {
    assertEquals(ast.expr.elements.length, 3);
  }
});

Ende.test("EdgeQL Parser - Named Tuple", () => {
  const source = `
    SELECT (name := "Ada", age := 25)
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery" && ast.expr.kind === "NamedTuple") {
    assertEquals(ast.expr.elements.length, 2);
    assertEquals(ast.expr.elements[0].name, "name");
  }
});

Ende.test("EdgeQL Parser - DISTINCT", () => {
  const source = `
    SELECT DISTINCT User.name
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.distinct, true);
  }
});

Ende.test("EdgeQL Parser - EXISTS", () => {
  const source = `
    SELECT User
    FILTER EXISTS .posts
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery" && ast.filter?.kind === "UnaryOp") {
    assertEquals(ast.filter.op, "EXISTS");
  }
});

Ende.test("EdgeQL Parser - Syntax Error", () => {
  const source = `
    SELECT User {
      name
      email  // Missing comma
    }
  `;

  assertThrows(
    () => {
      const parser = new EdgeQLParser(source);
      parser.parse();
    },
    SyntaxError,
    "Expected ',' or '}'"
  );
});

Ende.test("EdgeQL Parser - GROUP BY simple property", () => {
  const source = `GROUP User BY .active`;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "GroupQuery");
  if (ast.kind === "GroupQuery") {
    assertEquals(ast.expr.kind, "TypeName");
    assertEquals(ast.using.length, 0);
    assertEquals(ast.by.elements.length, 1);
  }
});

Ende.test("EdgeQL Parser - GROUP BY multiple expressions", () => {
  const source = `GROUP User BY .active, .age`;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "GroupQuery");
  if (ast.kind === "GroupQuery") {
    assertEquals(ast.by.elements.length, 2);
  }
});

Ende.test("EdgeQL Parser - GROUP with USING binding", () => {
  const source = `GROUP User USING dept := .department BY dept`;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "GroupQuery");
  if (ast.kind === "GroupQuery") {
    assertEquals(ast.using.length, 1);
    assertEquals(ast.using[0].name.name, "dept");
    assertEquals(ast.using[0].value.kind, "Path");
    assertEquals(ast.by.elements.length, 1);
  }
});

Ende.test("EdgeQL Parser - GROUP BY with FILTER (HAVING)", () => {
  const source = `GROUP User BY .department FILTER count(User) > 2`;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "GroupQuery");
  if (ast.kind === "GroupQuery") {
    assertEquals(ast.expr.kind, "TypeName");
    assertEquals(ast.by.elements.length, 1);
    // Verify the filter field exists and is a BinaryOp (count(User) > 2)
    assertEquals(ast.filter?.kind, "BinaryOp");
    if (ast.filter?.kind === "BinaryOp") {
      assertEquals(ast.filter.op, ">");
      assertEquals(ast.filter.left.kind, "FunctionCall");
      if (ast.filter.left.kind === "FunctionCall") {
        assertEquals(ast.filter.left.name.parts[0], "count");
      }
      assertEquals(ast.filter.right.kind, "Literal");
      if (ast.filter.right.kind === "Literal") {
        assertEquals(ast.filter.right.value, 2);
      }
    }
  }
});

// =========================================================================
// Window Function Parsing
// =========================================================================

Ende.test("EdgeQL Parser - Window function: row_number() OVER (PARTITION BY ... ORDER BY ...)", () => {
  const source = `
    SELECT User {
      name,
      rank := row_number() OVER (PARTITION BY .department ORDER BY .salary DESC)
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.shape?.elements.length, 2);
    const rankElement = ast.shape?.elements[1];
    assertEquals(rankElement?.name?.name, "rank");
    assertEquals(rankElement?.computable, true);
    assertEquals(rankElement?.expr.kind, "WindowFunctionCall");

    if (rankElement?.expr.kind === "WindowFunctionCall") {
      assertEquals(rankElement.expr.name.parts[0], "row_number");
      assertEquals(rankElement.expr.args.length, 0);
      assertEquals(rankElement.expr.over.kind, "WindowOverClause");
      assertEquals(rankElement.expr.over.partitionBy?.length, 1);
      assertEquals(rankElement.expr.over.orderBy?.length, 1);
      assertEquals(rankElement.expr.over.orderBy?.[0].direction, "DESC");
    }
  }
});

Ende.test("EdgeQL Parser - Aggregate as window: sum(.salary) OVER (PARTITION BY .department)", () => {
  const source = `
    SELECT User {
      name,
      dept_total := sum(.salary) OVER (PARTITION BY .department)
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    const deptTotalElement = ast.shape?.elements[1];
    assertEquals(deptTotalElement?.expr.kind, "WindowFunctionCall");

    if (deptTotalElement?.expr.kind === "WindowFunctionCall") {
      assertEquals(deptTotalElement.expr.name.parts[0], "sum");
      assertEquals(deptTotalElement.expr.args.length, 1);
      assertEquals(deptTotalElement.expr.over.partitionBy?.length, 1);
      assertEquals(deptTotalElement.expr.over.orderBy, undefined);
      assertEquals(deptTotalElement.expr.over.frame, undefined);
    }
  }
});

Ende.test("EdgeQL Parser - Window function with frame spec", () => {
  const source = `
    SELECT User {
      name,
      rn := row_number() OVER (ORDER BY .id ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    const rnElement = ast.shape?.elements[1];
    assertEquals(rnElement?.expr.kind, "WindowFunctionCall");

    if (rnElement?.expr.kind === "WindowFunctionCall") {
      assertEquals(rnElement.expr.name.parts[0], "row_number");
      assertEquals(rnElement.expr.over.partitionBy, undefined);
      assertEquals(rnElement.expr.over.orderBy?.length, 1);
      assertEquals(rnElement.expr.over.frame?.kind, "WindowFrameClause");
      assertEquals(rnElement.expr.over.frame?.mode, "ROWS");
      assertEquals(
        rnElement.expr.over.frame?.start.type,
        "UNBOUNDED PRECEDING"
      );
      assertEquals(rnElement.expr.over.frame?.end?.type, "CURRENT ROW");
    }
  }
});

Ende.test("EdgeQL Analyzer - Type Checking", () => {
  const source = `
    SELECT User {
      name,
      email
    }
    FILTER .age > 18
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  const analyzer = new EdgeQLAnalyzer();
  const errors = analyzer.analyze(ast);

  // Without schema, analyzer should still run without crashing
  assertEquals(Array.isArray(errors), true);
});

Ende.test("frame exclusion parsing - EXCLUDE CURRENT ROW", () => {
  const source = `
    SELECT User {
      name,
      rn := row_number() OVER (ORDER BY .name ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE CURRENT ROW)
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    const rnElement = ast.shape?.elements[1];
    assertEquals(rnElement?.expr.kind, "WindowFunctionCall");

    if (rnElement?.expr.kind === "WindowFunctionCall") {
      assertEquals(rnElement.expr.over.frame?.kind, "WindowFrameClause");
      assertEquals(rnElement.expr.over.frame?.mode, "ROWS");
      assertEquals(
        rnElement.expr.over.frame?.start.type,
        "UNBOUNDED PRECEDING"
      );
      assertEquals(rnElement.expr.over.frame?.end?.type, "CURRENT ROW");
      assertEquals(rnElement.expr.over.frame?.exclude, "CURRENT ROW");
    }
  }
});

Ende.test("frame exclusion parsing - EXCLUDE GROUP", () => {
  const source = `
    SELECT User {
      name,
      rn := row_number() OVER (ORDER BY .name ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE GROUP)
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    const rnElement = ast.shape?.elements[1];
    assertEquals(rnElement?.expr.kind, "WindowFunctionCall");

    if (rnElement?.expr.kind === "WindowFunctionCall") {
      assertEquals(rnElement.expr.over.frame?.kind, "WindowFrameClause");
      assertEquals(rnElement.expr.over.frame?.exclude, "GROUP");
    }
  }
});

Ende.test("frame exclusion parsing - EXCLUDE TIES", () => {
  const source = `
    SELECT User {
      name,
      rn := row_number() OVER (ORDER BY .name ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE TIES)
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    const rnElement = ast.shape?.elements[1];
    assertEquals(rnElement?.expr.kind, "WindowFunctionCall");

    if (rnElement?.expr.kind === "WindowFunctionCall") {
      assertEquals(rnElement.expr.over.frame?.kind, "WindowFrameClause");
      assertEquals(rnElement.expr.over.frame?.exclude, "TIES");
    }
  }
});

Ende.test("frame exclusion parsing - EXCLUDE NO OTHERS", () => {
  const source = `
    SELECT User {
      name,
      rn := row_number() OVER (ORDER BY .name ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE NO OTHERS)
    }
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    const rnElement = ast.shape?.elements[1];
    assertEquals(rnElement?.expr.kind, "WindowFunctionCall");

    if (rnElement?.expr.kind === "WindowFunctionCall") {
      assertEquals(rnElement.expr.over.frame?.kind, "WindowFrameClause");
      assertEquals(rnElement.expr.over.frame?.exclude, "NO OTHERS");
    }
  }
});

// =========================================================================
// Recursive CTE Parsing
// =========================================================================

Ende.test("EdgeQL Parser - WITH RECURSIVE binding", () => {
  const source = `WITH RECURSIVE nums := (SELECT User) SELECT nums`;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "WithBlock");
  if (ast.kind === "WithBlock") {
    assertEquals(ast.bindings.length, 1);
    assertEquals(ast.bindings[0].name.name, "nums");
    assertEquals(ast.bindings[0].recursive, true);
    assertEquals(ast.body.kind, "SelectQuery");
  }
});

Ende.test("EdgeQL Parser - WITH non-recursive default", () => {
  const source = `WITH active := (SELECT User) SELECT active`;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "WithBlock");
  if (ast.kind === "WithBlock") {
    assertEquals(ast.bindings.length, 1);
    assertEquals(ast.bindings[0].name.name, "active");
    assertEquals(ast.bindings[0].recursive, undefined);
    assertEquals(ast.body.kind, "SelectQuery");
  }
});

Ende.test("EdgeQL Parser - WITH mixed recursive and non-recursive", () => {
  const source = `
    WITH
      RECURSIVE tree := (SELECT User),
      flat := (SELECT User)
    SELECT tree
  `;

  const parser = new EdgeQLParser(source);
  const ast = parser.parse();

  assertEquals(ast.kind, "WithBlock");
  if (ast.kind === "WithBlock") {
    assertEquals(ast.bindings.length, 2);
    assertEquals(ast.bindings[0].name.name, "tree");
    assertEquals(ast.bindings[0].recursive, true);
    assertEquals(ast.bindings[1].name.name, "flat");
    assertEquals(ast.bindings[1].recursive, undefined);
  }
});

// Error recovery (P2-06): parseWithRecovery() collects every error and skips
// to the next plausible statement boundary instead of throwing on the first.

Ende.test("EdgeQL Parser - parseWithRecovery: clean source has zero errors", () => {
  const source = `SELECT User; SELECT Post`;

  const { queries, errors } = new EdgeQLParser(source).parseWithRecovery();

  assertEquals(errors.length, 0);
  assertEquals(queries.length, 2);
});

Ende.test("EdgeQL Parser - parseWithRecovery: collects multiple errors in one pass", () => {
  // Three statements: bad / good / bad. The first and third use lex-valid
  // tokens that don't form a valid query (top-level WHERE, INSERT-without-
  // type), so the parser errors but the lexer doesn't throw. Recovery
  // should yield one good query (`SELECT User`) plus at least two errors.
  const source = `WHERE x; SELECT User; INSERT FROM`;

  const { queries, errors } = new EdgeQLParser(source).parseWithRecovery();

  assertEquals(queries.length, 1);
  assertEquals(queries[0].kind, "SelectQuery");
  // At least one error per malformed statement; sub-clause errors may
  // multiply, so check >= 2 rather than ===.
  assertEquals(errors.length >= 2, true);
});

Ende.test("EdgeQL Parser - parseWithRecovery: never throws on grammar-malformed input", () => {
  // Lex-valid but parse-invalid sources. Lexer-level recovery is out of
  // scope for P2-06 — the lexer throws on stray punctuation, and that's
  // a separate concern handled by callers wrapping the constructor.
  const sources = [
    "",
    ";;;",
    "SELECT FROM WHERE",
    "INSERT 123",
    "UPDATE FROM",
    "SELECT User; WHERE bad; SELECT Post"
  ];

  for (const src of sources) {
    // Contract: doesn't throw. Empty / whitespace-only input may have
    // zero errors and zero queries — both are valid outcomes.
    const { errors, queries } = new EdgeQLParser(src).parseWithRecovery();
    void errors;
    void queries;
  }
});

Ende.test("EdgeQL Parser - parseWithRecovery: recovers across malformed → good", () => {
  // The first statement is bogus; recovery should land on `SELECT Post`
  // and produce a clean query for it.
  const source = `WHERE wat; SELECT Post`;

  const { queries, errors } = new EdgeQLParser(source).parseWithRecovery();

  assertEquals(errors.length >= 1, true);
  assertEquals(queries.length, 1);
  assertEquals(queries[0].kind, "SelectQuery");
});

Ende.test("EdgeQL Parser - parse() still throws on first error (backward compat)", () => {
  assertThrows(
    () => new EdgeQLParser("SELECT @@@").parse(),
    SyntaxError
  );
});

// --- Gap #1: { * } splat shape ---

Ende.test("EdgeQL Parser - SELECT with { * } splat shape", () => {
  const ast = new EdgeQLParser("SELECT User { * }").parse();
  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.shape?.elements.length, 1);
    const elt = ast.shape!.elements[0];
    assertEquals(elt.splat, true);
  }
});

Ende.test("EdgeQL Parser - { * } splat coexists with FILTER and ORDER BY", () => {
  const ast = new EdgeQLParser(
    "SELECT User { * } FILTER .active = true ORDER BY .name"
  )
    .parse();
  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.shape?.elements[0].splat, true);
    assertEquals(ast.filter !== undefined, true);
    assertEquals(ast.orderBy?.length, 1);
  }
});

// --- Gap #2: LIMIT and OFFSET together (in either order) ---

Ende.test("EdgeQL Parser - SELECT with LIMIT then OFFSET", () => {
  const ast = new EdgeQLParser(
    "SELECT User { id } LIMIT 10 OFFSET 20"
  )
    .parse();
  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.limit?.kind, "Literal");
    assertEquals(ast.offset?.kind, "Literal");
  }
});

Ende.test("EdgeQL Parser - SELECT with OFFSET then LIMIT", () => {
  const ast = new EdgeQLParser(
    "SELECT User { id } OFFSET 20 LIMIT 10"
  )
    .parse();
  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.limit?.kind, "Literal");
    assertEquals(ast.offset?.kind, "Literal");
  }
});

// --- Gap #3: multi-key ORDER BY with `then` ---

Ende.test("EdgeQL Parser - ORDER BY with multiple keys joined by THEN", () => {
  const ast = new EdgeQLParser(
    "SELECT User { id } ORDER BY .createdAt DESC THEN .name"
  )
    .parse();
  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.orderBy?.length, 2);
    assertEquals(ast.orderBy?.[0].direction, "DESC");
    assertEquals(ast.orderBy?.[1].direction, undefined);
  }
});

Ende.test("EdgeQL Parser - ORDER BY with three keys via THEN", () => {
  const ast = new EdgeQLParser(
    "SELECT User { id } ORDER BY .a THEN .b DESC THEN .c"
  )
    .parse();
  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.orderBy?.length, 3);
  }
});

// --- Gap #4: <array<T>> nested generic types in casts ---

Ende.test("EdgeQL Parser - cast with <array<str>> nested generic type", () => {
  const ast = new EdgeQLParser(
    "SELECT User { id } FILTER .name IN array_unpack(<array<str>>$names)"
  )
    .parse();
  assertEquals(ast.kind, "SelectQuery");
});

Ende.test("EdgeQL Parser - parseTypeName captures subtypes on <array<int64>>", () => {
  // The shape we care about: TypeName for "array" with one subtype "int64".
  // Use a bare cast so we can inspect the AST shape directly.
  const ast = new EdgeQLParser(
    "SELECT <array<int64>>$ids"
  )
    .parse();
  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery" && ast.expr.kind === "TypeCast") {
    assertEquals(ast.expr.type.name.parts, ["array"]);
    assertEquals(ast.expr.type.subtypes?.length, 1);
    assertEquals(ast.expr.type.subtypes?.[0].name.parts, ["int64"]);
  }
});

// --- Named-tuple casts: <tuple<name: str, url: str>> ---

Ende.test("EdgeQL Parser - named-tuple cast parses and captures field names", () => {
  const ast = new EdgeQLParser(
    "SELECT <tuple<name: str, url: str>>$c"
  )
    .parse();
  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery" && ast.expr.kind === "TypeCast") {
    assertEquals(ast.expr.type.name.parts, ["tuple"]);
    assertEquals(ast.expr.type.subtypes?.length, 2);
    assertEquals(ast.expr.type.subtypes?.[0].fieldName, "name");
    assertEquals(ast.expr.type.subtypes?.[0].name.parts, ["str"]);
    assertEquals(ast.expr.type.subtypes?.[1].fieldName, "url");
    assertEquals(ast.expr.type.subtypes?.[1].name.parts, ["str"]);
  }
});

// `when` is a keyword (CASE WHEN) but still a valid tuple field name, bare
// or backtick-quoted, as it already is in named tuple literals and paths.
Ende.test("EdgeQL Parser - named-tuple cast accepts `when` as a field name", () => {
  for (const field of ["when", "`when`"]) {
    const ast = new EdgeQLParser(`SELECT <tuple<n: int64, ${field}: datetime>>$c`).parse();
    assertEquals(ast.kind, "SelectQuery");
    if (ast.kind === "SelectQuery" && ast.expr.kind === "TypeCast") {
      assertEquals(ast.expr.type.subtypes?.[1].fieldName, "when", field);
      assertEquals(ast.expr.type.subtypes?.[1].name.parts, ["datetime"], field);
    } else {
      throw new Error(`expected a TypeCast for ${field}`);
    }
  }
});

Ende.test("EdgeQL Parser - positional tuple cast still parses without field names", () => {
  const ast = new EdgeQLParser(
    "SELECT <tuple<str, int64>>$c"
  )
    .parse();
  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery" && ast.expr.kind === "TypeCast") {
    assertEquals(ast.expr.type.subtypes?.length, 2);
    assertEquals(ast.expr.type.subtypes?.[0].fieldName, undefined);
    assertEquals(ast.expr.type.subtypes?.[1].name.parts, ["int64"]);
  }
});

Ende.test("EdgeQL Parser - array of named tuple cast parses", () => {
  const ast = new EdgeQLParser(
    "SELECT <array<tuple<title: str, url: str>>>$links"
  )
    .parse();
  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery" && ast.expr.kind === "TypeCast") {
    assertEquals(ast.expr.type.name.parts, ["array"]);
    const inner = ast.expr.type.subtypes?.[0];
    assertEquals(inner?.name.parts, ["tuple"]);
    assertEquals(inner?.subtypes?.[0].fieldName, "title");
    assertEquals(inner?.subtypes?.[1].fieldName, "url");
  }
});

// A nested `(select …)` must not change how the enclosing select's operand is
// parsed: the shape after `select (insert … { link := (select …) })` belongs
// to the outer select, exactly as it does without the nested select.
Ende.test("EdgeQL Parser - shape after a mutation operand stays on the select when the mutation nests a select", () => {
  const plain = new EdgeQLParser("select (insert GitRef { name := <str>$n }) { id }").parse();
  const nested = new EdgeQLParser(
    "select (insert GitRef { program := (select Program filter .id = <uuid>$p), name := <str>$n }) { id }"
  )
    .parse();

  for (const ast of [plain, nested]) {
    assertEquals(ast.kind, "SelectQuery");
    if (ast.kind === "SelectQuery") {
      assertEquals(ast.expr.kind, "Subquery");
      assertEquals(ast.shape?.elements.length, 1);
    }
  }
});

// The link properties a mutation operand sets on a target
// (`(select …) { @rank := 1 }`) are the target's shape, not dropped (`+=`)
// or a syntax error (a set of targets) because the select keeps its shape.
Ende.test("EdgeQL Parser - a mutation operand keeps the shapes of its assignments' values", () => {
  for (
    const edgeql of [
      "select (update Cart set { items += (select Item filter .name = 'a') { @rank := 1 } }) { id }",
      "select (update Cart set { items := {(select Item filter .name = 'a') { @rank := 1 }, (select Item filter .name = 'b')} }) { id }"
    ]
  ) {
    const ast = new EdgeQLParser(edgeql).parse();
    if (ast.kind !== "SelectQuery" || ast.expr.kind !== "Subquery" || ast.expr.query.kind !== "UpdateQuery") {
      throw new Error(`unexpected AST: ${JSON.stringify(ast)}`);
    }
    const value = ast.expr.query.shape.elements[0].expr;
    const target = value?.kind === "SetExpr" ? value.elements[0] : value;
    assertEquals(target?.kind, "ShapeExpr", edgeql);
    assertEquals(ast.shape?.elements.length, 1, edgeql);
  }
});

Ende.test("EdgeQL Parser - a nested select still parses its own shape and trailing clauses", () => {
  const ast = new EdgeQLParser("select (select User { name } filter .name = 'a') { name } limit 1").parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery" && ast.expr.kind === "Subquery" && ast.expr.query.kind === "SelectQuery") {
    assertEquals(ast.expr.query.shape?.elements.length, 1);
    assertEquals(ast.expr.query.filter?.kind, "BinaryOp");
    assertEquals(ast.shape?.elements.length, 1);
    assertEquals(ast.limit?.kind, "Literal");
  } else {
    throw new Error(`unexpected AST: ${JSON.stringify(ast)}`);
  }
});

// --- Cast precedence (D8) ---
//
// A cast applies to the full postfix expression that follows it (subscript,
// call, path) and stops at the first binary operator — Gel's P_TYPECAST sits
// below P_BRACKET / P_PAREN / P_DOT and above every operator.

function castOperand(source: string): { cast: string; operand: Expression; } {
  const expr = new EdgeQLParser(source).parseExpressionOnly();
  if (expr.kind !== "TypeCast") {
    throw new Error(`expected a TypeCast at the top of '${source}', got ${expr.kind}`);
  }
  return { cast: expr.type.name.parts.join("::"), operand: expr.expr };
}

Ende.test("EdgeQL Parser - cast precedence: <str>x['k'] casts the subscript", () => {
  const { cast, operand } = castOperand("<str>x['k']");

  assertEquals(cast, "str");
  assertEquals(operand.kind, "IndexExpression");
});

Ende.test("EdgeQL Parser - cast precedence: <array<str>>x['k'] casts the subscript", () => {
  const expr = new EdgeQLParser("<array<str>>x['k']").parseExpressionOnly();

  assertEquals(expr.kind, "TypeCast");
  if (expr.kind === "TypeCast") {
    assertEquals(expr.type.name.parts, ["array"]);
    assertEquals(expr.expr.kind, "IndexExpression");
  }
});

Ende.test("EdgeQL Parser - cast precedence: <str>f(x) casts the call", () => {
  const { operand } = castOperand("<str>json_get(x, 'k')");

  assertEquals(operand.kind, "FunctionCall");
});

Ende.test("EdgeQL Parser - cast precedence: <str>a.b and <str>.a.b cast the path", () => {
  for (const source of ["<str>a.b", "<str>.a.b"]) {
    const { operand } = castOperand(source);

    assertEquals(operand.kind, "Path", source);
    if (operand.kind === "Path") {
      assertEquals(operand.steps.map(step => step.name).slice(-2), ["a", "b"], source);
    }
  }
});

Ende.test("EdgeQL Parser - cast precedence: a cast does not swallow a binary operator", () => {
  const expr = new EdgeQLParser("<str>x ++ 'a'").parseExpressionOnly();

  assertEquals(expr.kind, "BinaryOp");
  if (expr.kind === "BinaryOp") {
    assertEquals(expr.op, "++");
    assertEquals(expr.left.kind, "TypeCast");
    assertEquals(expr.right.kind, "Literal");
  }
});

Ende.test("EdgeQL Parser - cast precedence: comparison and arithmetic stay outside the cast", () => {
  const comparison = new EdgeQLParser("<int64>x['n'] + 1 = <int64>$y").parseExpressionOnly();

  assertEquals(comparison.kind, "BinaryOp");
  if (comparison.kind === "BinaryOp") {
    assertEquals(comparison.op, "=");
    assertEquals(comparison.left.kind, "BinaryOp");
    assertEquals(comparison.right.kind, "TypeCast");
  }
});

Ende.test("EdgeQL Parser - cast precedence: chained casts nest right to left", () => {
  const { cast, operand } = castOperand("<Program><uuid>item['p']");

  assertEquals(cast, "Program");
  assertEquals(operand.kind, "TypeCast");
  if (operand.kind === "TypeCast") {
    assertEquals(operand.expr.kind, "IndexExpression");
  }
});

Ende.test("EdgeQL Parser - cast precedence: a parenthesized cast can still be subscripted", () => {
  const expr = new EdgeQLParser("(<json>$x)['a']").parseExpressionOnly();

  assertEquals(expr.kind, "IndexExpression");
  if (expr.kind === "IndexExpression") {
    assertEquals(expr.expr.kind, "TypeCast");
  }
});

Ende.test("EdgeQL Parser - cast precedence: a shape after a cast operand stays on the select", () => {
  const ast = new EdgeQLParser("select User { name } filter .id = <uuid>$id").parse();

  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    assertEquals(ast.filter?.kind, "BinaryOp");
  }
});

// --- Function arguments with select clauses: count(X filter …) ---

Ende.test("EdgeQL Parser - a function argument can carry filter / order by / limit", () => {
  const expr = new EdgeQLParser("count(User filter .active order by .name limit 5)").parseExpressionOnly();

  assertEquals(expr.kind, "FunctionCall");
  if (expr.kind === "FunctionCall") {
    assertEquals(expr.args.length, 1);
    const arg = expr.args[0].value;
    assertEquals(arg.kind, "Subquery");
    if (arg.kind === "Subquery" && arg.query.kind === "SelectQuery") {
      assertEquals(arg.query.expr.kind, "TypeName");
      assertEquals(arg.query.filter?.kind, "Path");
      assertEquals(arg.query.orderBy?.length, 1);
      assertEquals(arg.query.limit?.kind, "Literal");
    }
  }
});

Ende.test("EdgeQL Parser - a filtered function argument is followed by more arguments", () => {
  const expr = new EdgeQLParser("f(User filter .active, 2)").parseExpressionOnly();

  assertEquals(expr.kind, "FunctionCall");
  if (expr.kind === "FunctionCall") {
    assertEquals(expr.args.map(arg => arg.value.kind), ["Subquery", "Literal"]);
  }
});

// --- Cardinality casts: <optional T>$x / <required T>$x ---

Ende.test("EdgeQL Parser - <optional str>$x is a str cast marked optional", () => {
  const expr = new EdgeQLParser("<optional str>$x").parseExpressionOnly();

  assertEquals(expr.kind, "TypeCast");
  if (expr.kind === "TypeCast") {
    assertEquals(expr.type.name.parts, ["str"]);
    assertEquals(expr.cardinality?.required, false);
    assertEquals(expr.expr.kind, "Parameter");
  }
});

Ende.test("EdgeQL Parser - <required T> and generic optional casts parse", () => {
  const required = new EdgeQLParser("<required int64>$n").parseExpressionOnly();
  assertEquals(required.kind === "TypeCast" && required.cardinality?.required, true);

  const generic = new EdgeQLParser("<optional array<str>>$tags").parseExpressionOnly();
  assertEquals(generic.kind, "TypeCast");
  if (generic.kind === "TypeCast") {
    assertEquals(generic.type.name.parts, ["array"]);
    assertEquals(generic.type.subtypes?.[0].name.parts, ["str"]);
    assertEquals(generic.cardinality?.required, false);
  }
});

// --- A cast's operand may be a prefix-operator expression: <int64>-7 ---

/*** `expr` as a fully parenthesized string, to read how it was grouped. ***/
function grouping(expr: Expression): string {
  switch (expr.kind) {
    case "BinaryOp":
      return `(${grouping(expr.left)} ${expr.op} ${grouping(expr.right)})`;
    case "Literal":
      return String(expr.value);
    case "Path":
      return expr.steps.map(step => `.${step.name}`).join("");
    case "TypeCast":
      return `(<${expr.type.name.parts.join("::")}>${grouping(expr.expr)})`;
    case "UnaryOp":
      return `(${expr.op} ${grouping(expr.operand)})`;
    default:
      return expr.kind;
  }
}

Ende.test("EdgeQL Parser - a cast applies to a prefix-operator operand", () => {
  const cases: [string, string][] = [
    ["<int64>-7", "(<int64>(- 7))"],
    ["<decimal>-7.5", "(<decimal>(- 7.5))"],
    ["<str>-1", "(<str>(- 1))"],
    ["<float64>+2", "(<float64>(+ 2))"],
    ["<int64>- -7", "(<int64>(- (- 7)))"],
    ["<bool>not true", "(<bool>(NOT true))"],
    ["<bool>exists .a", "(<bool>(EXISTS .a))"],
    ["<int64>-<str>.a", "(<int64>(- (<str>.a)))"]
  ];
  for (const [source, expected] of cases) {
    assertEquals(grouping(new EdgeQLParser(source).parseExpressionOnly()), expected, source);
  }
});

Ende.test("EdgeQL Parser - a cast over a prefix operator binds tighter than a binary operator", () => {
  const cases: [string, string][] = [
    // The prefix operator's own precedence decides how far its operand
    // reaches; the cast then applies to that, as in Gel's grammar.
    ["<int64>-7 + 1", "((<int64>(- 7)) + 1)"],
    ["<int64>-7 * 2", "((<int64>(- 7)) * 2)"],
    ["<str>-1 ++ 'a'", "((<str>(- 1)) ++ a)"],
    ["1 - <int64>-7", "(1 - (<int64>(- 7)))"],
    ["<bool>not true and false", "((<bool>(NOT true)) AND false)"],
    ["<bool>not .a = 1", "(<bool>(NOT (.a = 1)))"],
    // Unchanged forms: a cast's plain operand stops at the first operator.
    ["<int64>7 + 1", "((<int64>7) + 1)"],
    ["<decimal>(-7) + 1", "((<decimal>(- 7)) + 1)"],
    ["-<int64>7 + 1", "((- (<int64>7)) + 1)"]
  ];
  for (const [source, expected] of cases) {
    assertEquals(grouping(new EdgeQLParser(source).parseExpressionOnly()), expected, source);
  }
});

// --- Numeric literal suffixes: 10n is a bigint, 1.5n a decimal ---

Ende.test("EdgeQL Lexer - n-suffixed numbers are bigint and decimal tokens", () => {
  const tokens = (source: string): [string, string][] => new EdgeQLLexer(source).tokenize().filter(t => t.type !== TokenType.EOF).map(t => [t.type, t.value]);

  assertEquals(tokens("10n"), [[TokenType.BIGINT, "10"]]);
  assertEquals(tokens("12345678901234567890n"), [[TokenType.BIGINT, "12345678901234567890"]]);
  assertEquals(tokens("1.5n"), [[TokenType.DECIMAL, "1.5"]]);
  assertEquals(tokens("1.50n"), [[TokenType.DECIMAL, "1.50"]]);
  assertEquals(tokens("1e3n"), [[TokenType.DECIMAL, "1e3"]]);
  // Without the suffix nothing changes.
  assertEquals(tokens("10"), [[TokenType.INTEGER, "10"]]);
  assertEquals(tokens("1.5"), [[TokenType.FLOAT, "1.5"]]);
});

Ende.test("EdgeQL Parser - bigint and decimal literals keep their digits as text", () => {
  const cases: [string, Expression][] = [
    ["10n", { kind: "Literal", type: "bigint", value: "10" }],
    ["12345678901234567890n", { kind: "Literal", type: "bigint", value: "12345678901234567890" }],
    ["1.5n", { kind: "Literal", type: "decimal", value: "1.5" }],
    ["1.50n", { kind: "Literal", type: "decimal", value: "1.50" }],
    ["-7n", { kind: "UnaryOp", op: "-", operand: { kind: "Literal", type: "bigint", value: "7" } }]
  ];
  for (const [source, expected] of cases) {
    assertEquals(new EdgeQLParser(source).parseExpressionOnly(), expected, source);
  }
});

Ende.test("EdgeQL Parser - a path from a name is rooted there, a relative path is not", () => {
  const rooted = new EdgeQLParser("User.posts.title").parseExpressionOnly();
  assertEquals(rooted.kind === "Path" && [rooted.rooted, rooted.steps.map(step => step.name)], [true, ["User", "posts", "title"]]);
  const relative = new EdgeQLParser(".posts.title").parseExpressionOnly();
  assertEquals(relative.kind === "Path" && [relative.rooted, relative.steps.map(step => step.name)], [undefined, ["posts", "title"]]);
});

Ende.test("EdgeQL Parser - a backlink from a name keeps the name as the path's root", () => {
  const path = new EdgeQLParser("User.<author[is Post].title").parseExpressionOnly();
  assertEquals(path.kind, "Path");
  if (path.kind === "Path") {
    assertEquals(path.rooted, true);
    assertEquals(path.steps.map(step => [step.type, step.name]), [["property", "User"], ["backlink", "author"], ["property", "title"]]);
  }
});

Ende.test("EdgeQL Parser - path steps record where they are", () => {
  const path = new EdgeQLParser("User\n  .posts.<author[is Post]").parseExpressionOnly();
  assertEquals(path.kind, "Path");
  if (path.kind === "Path") {
    assertEquals(path.steps.slice(1).map(step => [step.span?.start.line, step.span?.start.column]), [[2, 4], [2, 9]]);
  }
});

Ende.test("EdgeQL Parser - a for body may be any expression", () => {
  const bare = new EdgeQLParser("for x in User union x.name").parse();
  assertEquals(bare.kind === "ForQuery" && bare.body.kind === "SelectQuery" && bare.body.expr.kind, "Path");

  const shaped = new EdgeQLParser("for x in User union x { name }").parse();
  assertEquals(shaped.kind === "ForQuery" && shaped.body.kind === "SelectQuery" && shaped.body.shape?.elements.length, 1);

  const parenthesized = new EdgeQLParser("for x in User union (x.name ++ '!')").parse();
  assertEquals(parenthesized.kind === "ForQuery" && parenthesized.body.kind === "SelectQuery" && parenthesized.body.expr.kind, "BinaryOp");

  const statement = new EdgeQLParser("for x in User union (insert Post { title := x.name })").parse();
  assertEquals(statement.kind === "ForQuery" && statement.body.kind, "InsertQuery");
});

Ende.test("EdgeQL Parser - a shaped computed path takes a filter and an order by", () => {
  const ast = new EdgeQLParser("select Person { r := .<manager[is Person] { name } filter .name != '' order by .name desc }").parse();
  assertEquals(ast.kind, "SelectQuery");
  if (ast.kind === "SelectQuery") {
    const [element] = ast.shape!.elements;
    assertEquals(element.expr.kind, "ShapeExpr");
    assertEquals(element.filter?.kind, "BinaryOp");
    assertEquals(element.orderBy?.map(item => item.direction), ["DESC"]);
  }
});

Ende.test("EdgeQL Parser - a named select expression is a with binding the select reads", () => {
  const ast = new EdgeQLParser("select u := User { name } filter u.name = 'a' order by u.name").parse();
  assertEquals(ast.kind, "WithBlock");
  if (ast.kind === "WithBlock") {
    assertEquals(ast.bindings.map(binding => binding.name.name), ["u"]);
    assertEquals(ast.bindings[0].value.kind !== "ShapeExpr", true);
    assertEquals(ast.body.kind, "SelectQuery");
    if (ast.body.kind === "SelectQuery") {
      assertEquals(ast.body.expr.kind === "Identifier" && ast.body.expr.name, "u");
      assertEquals(ast.body.shape?.elements.length, 1);
      assertEquals(ast.body.filter?.kind, "BinaryOp");
      assertEquals(ast.body.orderBy?.length, 1);
    }
  }
});

Ende.test("EdgeQL Parser - a named select expression: scalars, distinct, subqueries and an enclosing with", () => {
  const scalar = new EdgeQLParser("select n := 1 + 1").parse();
  assertEquals(scalar.kind === "WithBlock" && scalar.bindings[0].value.kind, "BinaryOp");
  assertEquals(scalar.kind === "WithBlock" && scalar.body.kind === "SelectQuery" && scalar.body.expr.kind, "Identifier");

  const distinct = new EdgeQLParser("select distinct x := {1, 1, 2}").parse();
  assertEquals(distinct.kind === "WithBlock" && distinct.body.kind === "SelectQuery" && distinct.body.distinct, true);

  // The enclosing with's bindings and the select's name are one binding list.
  const enclosed = new EdgeQLParser("with a := 1 select b := a + 1").parse();
  assertEquals(enclosed.kind === "WithBlock" && enclosed.bindings.map(binding => binding.name.name), ["a", "b"]);
  assertEquals(enclosed.kind === "WithBlock" && enclosed.body.kind, "SelectQuery");

  const nested = new EdgeQLParser("select (select n := 1 + 1)").parse();
  assertEquals(nested.kind === "SelectQuery" && nested.expr.kind === "Subquery" && nested.expr.query.kind, "WithBlock");
});

// Gel's set operators join expressions wherever one stands alone: a bare
// expression (a schema computed's), a parenthesized one, a call's argument,
// a shape element's value. `intersect` binds tighter than `union`.
Ende.test("Parser - union, except and intersect in expression position", () => {
  const union = new EdgeQLParser(".a union .b").parseExpressionOnly();
  assertEquals(union.kind === "BinaryOp" ? union.op : union.kind, "UNION");
  const mixed = new EdgeQLParser("{1, 2} union {3} intersect {3}").parseExpressionOnly();
  assertEquals(mixed.kind === "BinaryOp" && mixed.right.kind === "BinaryOp" ? [mixed.op, mixed.right.op] : mixed.kind, ["UNION", "INTERSECT"]);
  const except = new EdgeQLParser("{1, 2} except 1 union 3").parseExpressionOnly();
  assertEquals(except.kind === "BinaryOp" && except.left.kind === "BinaryOp" ? [except.op, except.left.op] : except.kind, ["UNION", "EXCEPT"]);
  for (const query of ["select count(.a union .b)", "select (.a union .b)", "select Foo { x := .a union .b }"]) {
    new EdgeQLParser(query).parse();
  }
});

Ende.test("Parser - ^ is a power: tighter than unary minus, right-associative, over a negated exponent", () => {
  const render = (expr: Expression): string =>
    expr.kind === "BinaryOp" ?
      `(${render(expr.left)} ${expr.op} ${render(expr.right)})` :
      expr.kind === "UnaryOp" ?
      `(${expr.op}${render(expr.operand)})` :
      expr.kind === "Literal" ?
      String(expr.value) :
      expr.kind;
  assertEquals(render(new EdgeQLParser("-2 ^ 2").parseExpressionOnly()), "(-(2 ^ 2))");
  assertEquals(render(new EdgeQLParser("2 ^ 3 ^ 2").parseExpressionOnly()), "(2 ^ (3 ^ 2))");
  assertEquals(render(new EdgeQLParser("2 * 3 ^ 2").parseExpressionOnly()), "(2 * (3 ^ 2))");
  assertEquals(render(new EdgeQLParser("2 ^ -1").parseExpressionOnly()), "(2 ^ (-1))");
});

Ende.test("Parser - not like and not ilike", () => {
  const notLike = new EdgeQLParser("'abc' not like 'a%'").parseExpressionOnly();
  assertEquals(notLike.kind === "BinaryOp" ? notLike.op : notLike.kind, "NOT LIKE");
  const notIlike = new EdgeQLParser("'abc' not ilike 'A%' and true").parseExpressionOnly();
  assertEquals(notIlike.kind === "BinaryOp" && notIlike.left.kind === "BinaryOp" ? [notIlike.op, notIlike.left.op] : notIlike.kind, ["AND", "NOT ILIKE"]);
  // `not in` and a leading `not` still parse as before.
  const notIn = new EdgeQLParser("1 not in {2}").parseExpressionOnly();
  assertEquals(notIn.kind === "BinaryOp" ? notIn.op : notIn.kind, "NOT IN");
  assertEquals(new EdgeQLParser("not 'a' like 'b'").parseExpressionOnly().kind, "UnaryOp");
});

Ende.test("Parser - a path off a parenthesized select is the path from its objects", () => {
  const expr = new EdgeQLParser("(select .teams order by .name limit 1).name.first").parseExpressionOnly();
  assertEquals(expr.kind, "Subquery");
  const block = expr.kind === "Subquery" && expr.query.kind === "WithBlock" ? expr.query : undefined;
  assertEquals(block?.bindings[0].value.kind, "Subquery");
  const body = block?.body.kind === "SelectQuery" ? block.body.expr : undefined;
  assertEquals(body?.kind === "Path" ? body.steps.map(step => step.name) : body, ["__path_root__", "name", "first"]);
});

Ende.test("Parser - `**` is not an EdgeQL operator; exponentiation is `^`", () => {
  assertThrows(() => new EdgeQLParser("select 2 ** 10").parse(), SyntaxError, "use '^' for exponentiation");
});
