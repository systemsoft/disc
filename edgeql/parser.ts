/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

/**
 * EdgeQL Parser - Parses EdgeQL tokens into AST
 */

import { SyntaxError } from "../lib/errors.ts";
import type { Span } from "../lib/types.ts";
import { stripStdModule } from "../lib/std-types.ts";
import * as AST from "./ast.ts";
import { EdgeQLLexer } from "./lexer.ts";
import { KEYWORDS, RESERVED_KEYWORDS, Token, TokenType } from "./tokens.ts";

/*** Prefix operators `parseUnaryExpression` parses, which may follow a cast: `<int64>-7`. ***/
const CAST_PREFIX_OPERATORS = [
  TokenType.DETACHED,
  TokenType.DISTINCT,
  TokenType.EXISTS,
  TokenType.MINUS,
  TokenType.PLUS,
  TokenType.TILDE
];

/*** Statements a `for` body may be, in parentheses: `union (insert …)`. ***/
const FOR_BODY_STATEMENTS = new Set<TokenType>([
  TokenType.DELETE,
  TokenType.FOR,
  TokenType.GROUP,
  TokenType.INSERT,
  TokenType.SELECT,
  TokenType.UPDATE,
  TokenType.WITH
]);

export class EdgeQLParser {
  private tokens: Token[];
  private current = 0;
  private skipShapeInPostfix = false;
  /**
   * The names `with` bindings, `for` variables and named selects bind where
   * the parser is. A bound name is an identifier even when it starts with a
   * capital letter, which otherwise reads as a type name (`with Foo := …
   * select Foo`).
   */
  private boundNames: string[] = [];
  /*** Each select pathOffExpression made, and the path in it that later steps extend. ***/
  private pathsOffExpressions = new WeakMap<AST.Expression, AST.Path>();

  /*** The text parsed, whose computeds' values shape elements keep (`ShapeElement.source`). ***/
  private readonly source: string;

  constructor(source: string) {
    this.source = source;
    const lexer = new EdgeQLLexer(source);
    this.tokens = lexer.tokenize();
  }

  parse(): AST.Query {
    const query = this.parseQuery();

    if (!this.isAtEnd()) {
      this.consume(TokenType.SEMICOLON, "Expected ';' or end of input");
    }

    return query;
  }

  /**
   * Parse a bare expression (no surrounding SELECT/INSERT/etc). Used by the
   * compiler to re-parse computed-property expressions captured at schema
   * load time — those live on `PropertyDef.computedExpr` as the EdgeQL
   * source of the right-hand side of `name := expr`.
   */
  parseExpressionOnly(): AST.Expression {
    const expr = this.parseSetExpression();
    if (!this.isAtEnd()) {
      this.consume(TokenType.SEMICOLON, "Expected ';' or end of input");
    }
    return expr;
  }

  /**
   * Parse with panic-mode error recovery (P2-06). Mirrors the SDL
   * parser's `parseWithRecovery`: the parser collects every query that
   * parses cleanly, records errors for the rest, and synchronizes to
   * the next plausible statement boundary (semicolon or top-level
   * query keyword) before continuing.
   *
   * Recovery is coarse-grained — an error inside a query bails out of
   * the whole query, not just the bad clause. That's the standard
   * trade-off for a recursive-descent parser without explicit recovery
   * grammar; finer-grained recovery is future work.
   *
   * The legacy throw-on-first-error `parse()` path is unchanged so
   * single-query call sites (the binary protocol, the HTTP handler)
   * keep their existing semantics. Use this method when you want to
   * surface every error in one pass — IDE / linter / multi-statement
   * REPL scenarios.
   */
  parseWithRecovery(): {
    queries: AST.Query[];
    errors: SyntaxError[];
  } {
    const queries: AST.Query[] = [];
    const errors: SyntaxError[] = [];

    while (!this.isAtEnd()) {
      // Skip leading separators between statements so a `;` after a
      // good query doesn't get reported as "expected query statement".
      while (this.match(TokenType.SEMICOLON)) {
        // no-op
      }
      if (this.isAtEnd()) {
        break;
      }

      const startPos = this.current;
      try {
        const query = this.parseQuery();
        queries.push(query);
        // Statements are semicolon-terminated. Tolerate a missing
        // trailing semicolon at EOF (matches `parse()`'s tolerance).
        if (!this.isAtEnd()) {
          if (this.check(TokenType.SEMICOLON)) {
            this.advance();
          } else {
            // Not at a separator — record the error and synchronize so
            // the next statement gets a fresh start.
            errors.push(this.error("Expected ';' between statements"));
            this.synchronize();
          }
        }
      } catch (err) {
        if (err instanceof SyntaxError) {
          errors.push(err);
        } else {
          throw err;
        }
        this.synchronize();
      }

      // Loop guard: if neither parseQuery nor synchronize advanced the
      // cursor (e.g. on a token the synchronize set already stops at),
      // force-advance one token so we never spin.
      if (this.current === startPos && !this.isAtEnd()) {
        this.advance();
      }
    }

    return { queries, errors };
  }

  /**
   * Skip tokens until the cursor is on something that plausibly starts
   * a new statement: a semicolon (advance past it) or a top-level query
   * keyword (stop on it). Used after a syntax error to drop the rest of
   * the malformed statement and resume parsing from a clean boundary.
   */
  private synchronize(): void {
    const STARTS = new Set<TokenType>([
      TokenType.SELECT,
      TokenType.INSERT,
      TokenType.UPDATE,
      TokenType.DELETE,
      TokenType.FOR,
      TokenType.WITH,
      TokenType.GROUP,
      TokenType.DESCRIBE,
      TokenType.EXPLAIN,
      TokenType.CONFIGURE,
      TokenType.SET
    ]);

    while (!this.isAtEnd()) {
      if (this.peek().type === TokenType.SEMICOLON) {
        this.advance();
        return;
      }
      if (STARTS.has(this.peek().type)) {
        return;
      }
      this.advance();
    }
  }

  private parseQuery(): AST.Query {
    let query: AST.Query;

    // WITH block
    if (this.check(TokenType.WITH)) {
      query = this.parseWithBlock();
    } // FOR query
    else if (this.check(TokenType.FOR)) {
      query = this.parseForQuery();
    } // SELECT query
    else if (this.check(TokenType.SELECT)) {
      query = this.parseSelectQuery();
    } // INSERT query
    else if (this.check(TokenType.INSERT)) {
      query = this.parseInsertQuery();
    } // UPDATE query
    else if (this.check(TokenType.UPDATE)) {
      query = this.parseUpdateQuery();
    } // DELETE query
    else if (this.check(TokenType.DELETE)) {
      query = this.parseDeleteQuery();
    } // GROUP query
    else if (this.check(TokenType.GROUP)) {
      query = this.parseGroupQuery();
    } // DESCRIBE query
    else if (this.check(TokenType.DESCRIBE)) {
      query = this.parseDescribe();
    } // SET GLOBAL query
    else if (this.check(TokenType.SET) && this.isSetGlobal()) {
      query = this.parseSetGlobal();
    } // EXPLAIN query
    else if (this.check(TokenType.EXPLAIN)) {
      query = this.parseExplainQuery();
    } // CONFIGURE query
    else if (this.check(TokenType.CONFIGURE)) {
      query = this.parseConfigureQuery();
    } // ADMINISTER query (a soft keyword: no other statement starts with a name)
    else if (this.check(TokenType.IDENT) && this.peek().value.toLowerCase() === "administer") {
      query = this.parseAdministerQuery();
    } else {
      throw this.error(`Expected query statement, got ${this.peek().value}`);
    }

    // Check for set operations at the query level (UNION, EXCEPT, INTERSECT)
    while (
      this.check(TokenType.UNION) || this.check(TokenType.EXCEPT) ||
      this.check(TokenType.INTERSECT)
    ) {
      const opToken = this.advance();
      const op = opToken.type === TokenType.UNION ?
        "UNION" :
        opToken.type === TokenType.EXCEPT ?
        "EXCEPT" :
        "INTERSECT";

      // The right operand is a statement, or any expression (`{1} union {2}`,
      // `(select A) union (select B)`).
      const right = FOR_BODY_STATEMENTS.has(this.peek().type) ? this.parseQuery() : this.parseExpressionAsSelect();

      // Convert queries to expressions
      const leftExpr: AST.Expression = { kind: "Subquery", query };
      const rightExpr: AST.Expression = { kind: "Subquery", query: right };
      const unionExpr = AST.createBinaryOp(op, leftExpr, rightExpr);

      // Wrap in a SELECT query
      query = {
        kind: "SelectQuery",
        distinct: false,
        expr: unionExpr
      };
    }

    return query;
  }

  private parseWithBlock(): AST.WithBlock {
    this.consume(TokenType.WITH, "Expected 'WITH'");

    // Check for WITH MODULE <name> — sets module scope for type resolution
    let module: string | undefined;
    if (this.check(TokenType.MODULE)) {
      this.advance(); // consume MODULE
      module = this.parseIdentifier().name;

      // If followed by a comma, continue parsing regular WITH bindings.
      // Otherwise the next token is the query body (SELECT, INSERT, etc.)
      if (!this.match(TokenType.COMMA)) {
        const body = this.parseQuery();
        return { kind: "WithBlock", module, bindings: [], body };
      }
    }

    // Each binding's name is bound in the bindings after it and in the body.
    return this.withBound([], () => this.parseWithBindings(module));
  }

  /*** The bindings and body of a `with` block, after `with [module <name>,]`. ***/
  private parseWithBindings(module: string | undefined): AST.WithBlock {
    const bindings: AST.WithBinding[] = [];

    do {
      let recursive = false;

      // Check for RECURSIVE modifier with look-ahead.
      // "recursive" is parsed as an IDENT. We distinguish the modifier from a
      // binding named "recursive" by peeking at the token after it: if the
      // next token is NOT `:=`, then "recursive" is a modifier and the real
      // binding name follows.
      if (
        this.check(TokenType.IDENT) &&
        this.peek().value.toLowerCase() === "recursive"
      ) {
        const nextPos = this.current + 1;
        if (
          nextPos < this.tokens.length &&
          this.tokens[nextPos].type !== TokenType.ASSIGN
        ) {
          this.advance(); // consume "recursive"
          recursive = true;
        }
      }

      const name = this.parseIdentifier();
      this.consume(TokenType.ASSIGN, "Expected ':=' in WITH binding");
      const value = this.withBound(recursive ? [name.name] : [], () => this.parseExpression());
      this.boundNames.push(name.name);

      bindings.push({
        kind: "WithBinding",
        name,
        value,
        recursive: recursive || undefined
      });
    } while (this.match(TokenType.COMMA));

    // A named select body (`with a := … select b := …`) adds its name to these
    // bindings: one CTE list.
    const named = this.check(TokenType.SELECT);
    const body = this.parseQuery();
    if (named && body.kind === "WithBlock") {
      return { bindings: [...bindings, ...body.bindings], body: body.body, kind: "WithBlock", module };
    }

    return { kind: "WithBlock", module, bindings, body };
  }

  private parseForQuery(): AST.ForQuery {
    const span = this.spanOf(this.consume(TokenType.FOR, "Expected 'FOR'"));

    const variable = this.parseIdentifier();
    this.consume(TokenType.IN, "Expected 'IN' after variable");

    // Parse iterator without consuming UNION at the top level
    const iterator = this.parseIfElseExpression();

    this.consume(TokenType.UNION, "Expected 'UNION' after iterator");

    // The body is a parenthesized statement, or any expression (Gel's
    // `union Expr`): `union x.name`, `union (x.name ++ '!')`, `union x { name }`.
    const statementBody = this.check(TokenType.LPAREN) && FOR_BODY_STATEMENTS.has(this.tokens[this.current + 1]?.type);
    if (!statementBody) {
      return { body: this.withBound([variable.name], () => this.parseExpressionAsSelect()), iterator, kind: "ForQuery", span, variable };
    }
    this.consume(TokenType.LPAREN, "Expected '(' after UNION");

    const body = this.withBound([variable.name], () => this.parseQuery());

    this.consume(TokenType.RPAREN, "Expected ')' after query body");

    return { body, iterator, kind: "ForQuery", span, variable };
  }

  /*** `parse()` with `names` bound (see `boundNames`). ***/
  private withBound<T>(names: string[], parse: () => T): T {
    const outer = this.boundNames.length;
    this.boundNames.push(...names);
    try {
      return parse();
    } finally {
      this.boundNames.length = outer;
    }
  }

  /*** An expression standing for a statement (`x { name }`, `x.name`), as the select of it. ***/
  private parseExpressionAsSelect(): AST.SelectQuery {
    const expr = this.parseExpression();
    return expr.kind === "ShapeExpr" ?
      { distinct: false, expr: expr.expr, kind: "SelectQuery", shape: expr.shape, span: expr.span } :
      { distinct: false, expr, kind: "SelectQuery", span: expr.span };
  }

  /**
   * `select …`, or Gel's named select `select x := expr …` as the with-block
   * it means, `with x := expr select x …`: the filter, order by and shape
   * read `x` as the element being selected.
   */
  private parseSelectQuery(): AST.SelectQuery | AST.WithBlock {
    this.consume(TokenType.SELECT, "Expected 'SELECT'");

    const distinct = this.match(TokenType.DISTINCT);

    if (this.check(TokenType.IDENT) && this.tokens[this.current + 1]?.type === TokenType.ASSIGN) {
      const name = this.parseIdentifier();
      this.advance(); // consume :=
      const select = this.withBound([name.name], () => this.parseSelectRest(distinct));
      const binding: AST.WithBinding = { kind: "WithBinding", name, value: select.expr };
      return { bindings: [binding], body: { ...select, expr: AST.createIdentifier(name.name) }, kind: "WithBlock" };
    }

    return this.parseSelectRest(distinct);
  }

  /*** A select after `select [distinct]`: its subject, shape and clauses. ***/
  private parseSelectRest(distinct: boolean): AST.SelectQuery {
    // Save state to prevent shape consumption. The flag is restored on the way
    // out (see the return below): a select nested in the operand of an
    // enclosing select must not switch the enclosing select's flag off, or
    // `select (insert T { l := (select …) }) { id }` loses its shape to a
    // ShapeExpr.
    const enclosingSkipShape = this.skipShapeInPostfix;
    this.skipShapeInPostfix = true;
    const expr = this.parseExpression();
    this.skipShapeInPostfix = false;

    let shape: AST.Shape | undefined;
    if (this.check(TokenType.LBRACE)) {
      shape = this.parseShape();
    }

    const clauses = this.parseSelectClauses();

    this.skipShapeInPostfix = enclosingSkipShape;

    return {
      kind: "SelectQuery",
      distinct,
      expr,
      shape,
      ...clauses
    };
  }

  /*** The `filter`, `order by`, `offset` and `limit` clauses that follow a select's subject. ***/
  private parseSelectClauses(): Pick<AST.SelectQuery, "filter" | "orderBy" | "offset" | "limit"> {
    let filter: AST.Expression | undefined;
    if (this.match(TokenType.FILTER)) {
      filter = this.parseExpression();
    }

    let orderBy: AST.OrderByClause[] | undefined;
    if (this.match(TokenType.ORDER)) {
      this.consume(TokenType.BY, "Expected 'BY' after 'ORDER'");
      orderBy = this.parseOrderByList();
    }

    // LIMIT and OFFSET in either order. The canonical Gel form is
    // OFFSET then LIMIT, but `LIMIT N OFFSET M` is the more common
    // idiom (matches SQL and is what the codegen filter API emits),
    // so accept both. Each may appear at most once.
    let offset: AST.Expression | undefined;
    let limit: AST.Expression | undefined;
    while (true) {
      if (this.match(TokenType.OFFSET)) {
        if (offset !== undefined) {
          throw this.error("Duplicate OFFSET clause");
        }
        offset = this.parseExpression();
        continue;
      }
      if (this.match(TokenType.LIMIT)) {
        if (limit !== undefined) {
          throw this.error("Duplicate LIMIT clause");
        }
        limit = this.parseExpression();
        continue;
      }
      break;
    }

    return { filter, orderBy, offset, limit };
  }

  private parseInsertQuery(): AST.InsertQuery {
    this.consume(TokenType.INSERT, "Expected 'INSERT'");

    const type = this.parseTypeName();
    const shape = this.parseShape();

    let unless: AST.ConflictClause | undefined;
    if (this.match(TokenType.UNLESS)) {
      this.consume(TokenType.CONFLICT, "Expected 'CONFLICT' after 'UNLESS'");

      let on: AST.Expression | undefined;
      if (this.match(TokenType.ON)) {
        on = this.parseExpression();
      }

      let elseClause: AST.Query | AST.Expression | undefined;
      if (this.match(TokenType.ELSE)) {
        elseClause = this.check(TokenType.LPAREN) ?
          this.parseSubquery() :
          this.parseExpression();
      }

      unless = {
        kind: "ConflictClause",
        on: on || AST.createLiteral("empty", null),
        else: elseClause
      };
    }

    return { kind: "InsertQuery", type, shape, unless };
  }

  private parseUpdateQuery(): AST.UpdateQuery {
    this.consume(TokenType.UPDATE, "Expected 'UPDATE'");

    const type = this.parseTypeName();

    let filter: AST.Expression | undefined;
    if (this.match(TokenType.FILTER)) {
      filter = this.parseExpression();
    }

    this.consume(TokenType.SET, "Expected 'SET' in UPDATE");
    const shape = this.parseShape();

    return { kind: "UpdateQuery", type, filter, shape };
  }

  private parseDeleteQuery(): AST.DeleteQuery {
    this.consume(TokenType.DELETE, "Expected 'DELETE'");

    const type = this.parseTypeName();

    let filter: AST.Expression | undefined;
    if (this.match(TokenType.FILTER)) {
      filter = this.parseExpression();
    }

    let orderBy: AST.OrderByClause[] | undefined;
    if (this.match(TokenType.ORDER)) {
      this.consume(TokenType.BY, "Expected 'BY' after 'ORDER'");
      orderBy = this.parseOrderByList();
    }

    let limit: AST.Expression | undefined;
    if (this.match(TokenType.LIMIT)) {
      limit = this.parseExpression();
    }

    return { kind: "DeleteQuery", type, filter, orderBy, limit };
  }

  private parseGroupQuery(): AST.GroupQuery {
    this.consume(TokenType.GROUP, "Expected 'GROUP'");

    // A shape on the grouped type is the group's, even in the subject of a
    // select that keeps its shape for itself (`select (group T { … } by …) { … }`).
    const enclosingSkipShape = this.skipShapeInPostfix;
    this.skipShapeInPostfix = false;
    const expr = this.parseExpression();
    this.skipShapeInPostfix = enclosingSkipShape;

    const using: AST.WithBinding[] = [];
    if (
      this.check(TokenType.IDENT) && this.peek().value.toLowerCase() === "using"
    ) {
      this.advance(); // consume 'using'
      do {
        const name = this.parseIdentifier();
        this.consume(TokenType.ASSIGN, "Expected ':=' in USING binding");
        const value = this.parseExpression();
        using.push({ kind: "WithBinding", name, value });
      } while (this.match(TokenType.COMMA));
    }

    this.consume(TokenType.BY, "Expected 'BY' in GROUP");

    const elements: AST.Expression[] = [];
    do {
      elements.push(this.parseExpression());
    } while (this.match(TokenType.COMMA));

    const by: AST.GroupByClause = { kind: "GroupByClause", elements };

    // Optional FILTER clause (compiles to SQL HAVING)
    let filter: AST.Expression | undefined;
    if (this.match(TokenType.FILTER)) {
      filter = this.parseExpression();
    }

    return { kind: "GroupQuery", expr, using, by, filter };
  }

  private parseDescribe(): AST.DescribeTypeQuery | AST.DescribeSchemaQuery {
    this.consume(TokenType.DESCRIBE, "Expected 'DESCRIBE'");

    if (this.match(TokenType.TYPE)) {
      // DESCRIBE TYPE <typeName>
      const parts: string[] = [];
      parts.push(this.parseIdentifier().name);

      while (this.match(TokenType.NAMESPACE)) {
        parts.push(this.parseIdentifier().name);
      }

      return { kind: "DescribeType", typeName: parts.join("::") };
    }

    if (this.match(TokenType.SCHEMA)) {
      return { kind: "DescribeSchema" };
    }

    throw this.error(
      `Expected 'TYPE' or 'SCHEMA' after 'DESCRIBE', got '${this.peek().value}'`
    );
  }

  private parseExplainQuery(): AST.ExplainQuery {
    this.consume(TokenType.EXPLAIN, "Expected 'EXPLAIN'");

    let analyze = false;
    let buffers = false;

    // Parse optional ANALYZE keyword
    if (this.check(TokenType.ANALYZE)) {
      this.advance();
      analyze = true;
    }

    // Parse optional BUFFERS keyword (contextual identifier)
    if (
      this.check(TokenType.IDENT) &&
      this.peek().value.toLowerCase() === "buffers"
    ) {
      this.advance();
      buffers = true;
    }

    // Parse the inner query
    const query = this.parseQuery();

    return {
      kind: "ExplainQuery",
      query,
      analyze,
      buffers
    };
  }

  private parseConfigureQuery(): AST.ConfigureQuery {
    this.consume(TokenType.CONFIGURE, "Expected 'CONFIGURE'");

    // Parse scope: SESSION | DATABASE | INSTANCE | SYSTEM. All four are
    // soft keywords — recognized only here. Hard-promoting them to
    // keyword tokens shadowed common type names like `Session`.
    const scopeKeywords: Record<string, AST.ConfigureScope> = {
      session: "SESSION",
      database: "DATABASE",
      instance: "INSTANCE",
      system: "SYSTEM"
    };
    // Gel's own spelling of the database scope: `configure current branch`
    // (and the pre-branch `configure current database`).
    let scope: AST.ConfigureScope | undefined;
    if (this.match(TokenType.CURRENT)) {
      const target = this.check(TokenType.IDENT) ? this.peek().value.toLowerCase() : "";
      if (target !== "branch" && target !== "database") {
        throw this.error(
          `Expected 'BRANCH' or 'DATABASE' after 'CONFIGURE CURRENT', got '${this.peek().value}'`
        );
      }
      scope = "DATABASE";
    } else {
      scope = this.check(TokenType.IDENT) ?
        scopeKeywords[this.peek().value.toLowerCase()] :
        undefined;
      if (!scope) {
        throw this.error(
          `Expected 'SESSION', 'DATABASE', 'INSTANCE', or 'SYSTEM' after 'CONFIGURE', got '${this.peek().value}'`
        );
      }
    }
    this.advance();

    // Parse action: SET or RESET
    if (this.match(TokenType.SET)) {
      // CONFIGURE <scope> SET <key> := <value>
      const key = this.parseConfigKey();
      this.consume(TokenType.ASSIGN, "Expected ':=' after config key");
      const value = this.parseExpression();
      return { kind: "ConfigureQuery", scope, action: "SET", key, value };
    }

    if (this.match(TokenType.RESET)) {
      // CONFIGURE <scope> RESET <key>
      const key = this.parseConfigKey();
      return { kind: "ConfigureQuery", scope, action: "RESET", key };
    }

    throw this.error(
      `Expected 'SET' or 'RESET' after 'CONFIGURE ${scope}', got '${this.peek().value}'`
    );
  }

  private parseAdministerQuery(): AST.AdministerQuery {
    this.advance();
    const operation = this.parseIdentifier().name;

    if (operation !== "statistics_update") {
      throw this.error(`Unknown 'ADMINISTER' command '${operation}': expected 'statistics_update(…)'`);
    }

    this.consume(TokenType.LPAREN, "Expected '(' after 'statistics_update'");
    const types: AST.TypeName[] = [];

    while (!this.check(TokenType.RPAREN)) {
      types.push(this.parseTypeName());

      if (!this.match(TokenType.COMMA))
        break;
    }

    this.consume(TokenType.RPAREN, "Expected ')' after the types");
    return { kind: "AdministerQuery", operation, types };
  }

  private parseConfigKey(): string {
    const parts: string[] = [];
    parts.push(this.parseIdentifier().name);

    // Allow dotted config keys: query.execution_timeout
    while (this.match(TokenType.DOT)) {
      parts.push(this.parseIdentifier().name);
    }

    return parts.join(".");
  }

  /**
   * Look-ahead to determine if SET is followed by GLOBAL.
   * Returns true without consuming any tokens.
   */
  private isSetGlobal(): boolean {
    const nextPos = this.current + 1;
    return nextPos < this.tokens.length &&
      this.tokens[nextPos].type === TokenType.GLOBAL;
  }

  /**
   * Parse SET GLOBAL <name> := <value>
   */
  private parseSetGlobal(): AST.SetGlobalQuery {
    this.consume(TokenType.SET, "Expected 'SET'");
    this.consume(TokenType.GLOBAL, "Expected 'GLOBAL' after 'SET'");

    const firstName = this.parseIdentifier().name;

    let name: string;
    let module: string | undefined;

    // Check for qualified name: module::name
    if (this.match(TokenType.NAMESPACE)) {
      module = firstName;
      name = this.parseIdentifier().name;
    } else {
      name = firstName;
    }

    this.consume(TokenType.ASSIGN, "Expected ':=' after global name");
    const value = this.parseExpression();

    return AST.createSetGlobalQuery(name, value, module);
  }

  private parseOrderByList(): AST.OrderByClause[] {
    const clauses: AST.OrderByClause[] = [];

    do {
      const expr = this.parseExpression();

      let direction: "ASC" | "DESC" | undefined;
      if (this.match(TokenType.ASC)) {
        direction = "ASC";
      } else if (this.match(TokenType.DESC)) {
        direction = "DESC";
      }

      let emptyOrder: "EMPTY FIRST" | "EMPTY LAST" | undefined;
      if (this.match(TokenType.EMPTY)) {
        if (
          this.check(TokenType.IDENT) &&
          this.peek().value.toLowerCase() === "first"
        ) {
          this.advance();
          emptyOrder = "EMPTY FIRST";
        } else if (
          this.check(TokenType.IDENT) &&
          this.peek().value.toLowerCase() === "last"
        ) {
          this.advance();
          emptyOrder = "EMPTY LAST";
        }
      }

      clauses.push({ kind: "OrderByClause", expr, direction, emptyOrder });
      // Gel/EdgeQL canonical separator is THEN. COMMA is also accepted for
      // SQL-flavored ergonomics; either chains the next sort key.
    } while (this.match(TokenType.COMMA) || this.match(TokenType.THEN));

    return clauses;
  }

  private parseShape(): AST.Shape {
    this.consume(TokenType.LBRACE, "Expected '{'");

    const elements: AST.ShapeElement[] = [];

    // An element's value is an expression of its own, whose shapes are its
    // own (`items += (select Item …) { @rank := 1 }`), even in the subject of
    // a select that keeps its shape for itself (`select (update … set { … }) { … }`).
    const enclosingSkipShape = this.skipShapeInPostfix;
    this.skipShapeInPostfix = false;
    while (!this.check(TokenType.RBRACE) && !this.isAtEnd()) {
      const element = this.parseShapeElement();
      elements.push(element);

      // If there are more elements, require a comma
      if (!this.check(TokenType.RBRACE)) {
        this.consume(TokenType.COMMA, "Expected ',' or '}'");
      } else {
        // Allow optional trailing comma
        this.match(TokenType.COMMA);
        break;
      }
    }
    this.skipShapeInPostfix = enclosingSkipShape;

    this.consume(TokenType.RBRACE, "Expected '}'");

    return AST.createShape(elements);
  }

  /**
   * Parse an optional `order by ...` clause trailing a link sub-shape, e.g.
   * `posts: { title } order by .created desc`. Only valid when the element
   * carried a nested shape; returns `undefined` when no `order by` follows.
   */
  /**
   * Trailing modifiers on a link sub-shape: `link: { ... } filter <expr>
   * order by <expr> [desc] offset <n> limit <n>`. All are optional and must
   * appear in that order, matching the statement-level clause order. Only a
   * shape element that actually has a sub-shape can carry them — a bare
   * property is followed by `,` or `}`, so the `shape` guard keeps a
   * statement-level `filter` from being swallowed by the last element of an
   * outer shape.
   */
  private parseShapeModifiers(
    shape: AST.Shape | undefined
  ): Pick<AST.ShapeElement, "filter" | "orderBy" | "offset" | "limit"> {
    if (!shape) {
      return {};
    }
    const filter = this.match(TokenType.FILTER) ?
      this.parseExpression() :
      undefined;
    if (!this.check(TokenType.ORDER) && !this.check(TokenType.OFFSET) && !this.check(TokenType.LIMIT)) {
      return { filter };
    }
    const { offset, orderBy, limit } = this.parseSelectClauses();
    return { filter, orderBy, ...(offset ? { offset } : {}), ...(limit ? { limit } : {}) };
  }

  private parseShapeElement(): AST.ShapeElement {
    let name: AST.Identifier | undefined;
    let computable = false;
    let cardinality: AST.Cardinality | undefined;

    // Splat shape: `{ * }` — expands to all scalar properties at compile time.
    // Must be checked before cardinality modifiers because `*` isn't a valid
    // operand for cardinality.
    if (this.match(TokenType.STAR)) {
      return {
        kind: "ShapeElement",
        expr: AST.createIdentifier("*"),
        splat: true
      };
    }

    // Check for cardinality modifiers
    if (this.match(TokenType.REQUIRED)) {
      cardinality = { kind: "Cardinality", required: true };
    } else if (this.match(TokenType.OPTIONAL)) {
      cardinality = { kind: "Cardinality", required: false };
    }

    if (this.match(TokenType.MULTI)) {
      cardinality = { ...cardinality, kind: "Cardinality", multi: true };
    } else if (this.match(TokenType.SINGLE)) {
      cardinality = { ...cardinality, kind: "Cardinality", multi: false };
    }

    // Check for polymorphic shape field: [IS Type].property
    if (this.check(TokenType.LBRACKET)) {
      const bracketCheckpoint = this.current;
      this.advance(); // consume [
      if (this.match(TokenType.IS)) {
        const typeName = this.parseTypeName();
        this.consume(
          TokenType.RBRACKET,
          "Expected ']' after type in polymorphic shape"
        );
        this.consume(
          TokenType.DOT,
          "Expected '.' after [IS Type] in polymorphic shape"
        );
        const propIdent = this.parseIdentifier();
        const propName = propIdent.name;

        // Build the expression as an Identifier for the property
        const expr: AST.Expression = AST.createIdentifier(propName);

        // Check for nested shape
        let shape: AST.Shape | undefined;
        if (this.check(TokenType.LBRACE)) {
          shape = this.parseShape();
        }

        return {
          kind: "ShapeElement",
          expr,
          name: propIdent,
          cardinality,
          shape,
          typeFilter: typeName.name.parts.join("::")
        };
      } else {
        // Not a polymorphic shape, rewind
        this.current = bracketCheckpoint;
      }
    }

    // Link property: `@role` or `@alias := expr`
    if (this.match(TokenType.AT)) {
      const ident = this.parseIdentifier();
      if (this.match(TokenType.ASSIGN)) {
        return AST.createShapeElement(this.parseExpression(), {
          name: ident,
          computable: true,
          cardinality,
          operator: ":=",
          linkProperty: true
        });
      }
      return AST.createShapeElement(
        AST.createPath([{ kind: "PathStep", type: "link_property", name: ident.name }]),
        { name: ident, cardinality, linkProperty: true }
      );
    }

    // Check if it's a computed property (name := expr)
    const checkpoint = this.current;
    if (this.checkIdentLike()) {
      const ident = this.parseIdentifier();

      const assignToken = this.peek();
      if (
        assignToken.type === TokenType.ASSIGN ||
        assignToken.type === TokenType.ADDASSIGN ||
        assignToken.type === TokenType.SUBASSIGN
      ) {
        // Computed property / UPDATE set clause. `:=` replaces, `+=` adds,
        // `-=` removes — only UPDATE set-clauses use `+=`/`-=`; INSERT and
        // SELECT shapes only ever produce `:=`.
        this.advance();
        const operator: ":=" | "+=" | "-=" = assignToken.type === TokenType.ADDASSIGN ?
          "+=" :
          assignToken.type === TokenType.SUBASSIGN ?
          "-=" :
          ":=";
        name = ident;
        computable = true;
        const start = this.peek().offset;
        const expr = this.parseSetExpression();
        const source = this.source.slice(start, this.peek().offset).trim();

        // Check for nested shape
        let shape: AST.Shape | undefined;
        if (this.check(TokenType.LBRACE)) {
          shape = this.parseShape();
        }

        // A shaped computed path may narrow and order its objects like a link
        // sub-shape: `r := .<manager[is Person] { name } filter … order by …`.
        return AST.createShapeElement(expr, {
          name,
          computable,
          cardinality,
          operator,
          shape,
          source,
          ...this.parseShapeModifiers(expr.kind === "ShapeExpr" ? expr.shape : shape)
        });
      } else if (this.match(TokenType.COLON)) {
        // Aliased property
        name = ident;

        // Check if the next token is a brace (nested shape)
        let expr: AST.Expression;
        let shape: AST.Shape | undefined;

        if (this.check(TokenType.LBRACE)) {
          // It's a nested shape, not an expression
          shape = this.parseShape();
          // Use the property name as the expression
          expr = AST.createIdentifier(name.name);
        } else {
          // It's an expression
          expr = this.parseExpression();

          // Check for nested shape after the expression
          if (this.check(TokenType.LBRACE)) {
            shape = this.parseShape();
          }
        }

        return AST.createShapeElement(expr, {
          name,
          computable: false,
          cardinality,
          shape,
          ...this.parseShapeModifiers(shape)
        });
      } else {
        // Reset if not a computed or aliased property
        this.current = checkpoint;
      }
    }

    // Regular property expression
    const expr = this.parseExpression();

    // Check for nested shape
    let shape: AST.Shape | undefined;
    if (this.check(TokenType.LBRACE)) {
      shape = this.parseShape();
    }

    return AST.createShapeElement(expr, {
      cardinality,
      shape,
      ...this.parseShapeModifiers(shape)
    });
  }

  private parseExpression(): AST.Expression {
    return this.parseIfElseExpression();
  }

  /**
   * An expression that may join sets with Gel's set operators, its loosest:
   * `union` and `except`, left-associative, and `intersect`, which binds
   * tighter (`a union b intersect c` is `a union (b intersect c)`). Where a
   * statement's clauses may precede it, `union` joins statements instead
   * (see parseQuery); this is for where they cannot: a bare expression, a
   * parenthesized one, a call's argument, a shape element's value.
   */
  private parseSetExpression(): AST.Expression {
    let expr = this.parseIntersectExpression();

    while (this.check(TokenType.UNION) || this.check(TokenType.EXCEPT)) {
      const op = this.advance().type === TokenType.UNION ? "UNION" : "EXCEPT";
      expr = AST.createBinaryOp(op, expr, this.parseIntersectExpression());
    }

    return expr;
  }

  private parseIntersectExpression(): AST.Expression {
    let expr = this.parseExpression();

    while (this.match(TokenType.INTERSECT)) {
      expr = AST.createBinaryOp("INTERSECT", expr, this.parseExpression());
    }

    return expr;
  }

  private parseIfElseExpression(): AST.Expression {
    const expr = this.parseOrExpression();

    if (this.match(TokenType.IF)) {
      const condition = this.parseOrExpression();
      this.consume(TokenType.ELSE, "Expected 'ELSE' in conditional");
      const elseExpr = this.parseIfElseExpression();

      return {
        kind: "IfElse",
        condition,
        then: expr,
        else: elseExpr
      };
    }

    return expr;
  }

  /**
   * Parse the searched-CASE body. Caller has already consumed the CASE
   * keyword. Grammar:
   *     when <expr> then <expr>  (one or more)
   *     [ else <expr> ]
   *     end
   * (P1-05)
   */
  private parseCaseExpression(): AST.CaseExpression {
    const whenClauses: Array<
      { condition: AST.Expression; result: AST.Expression; }
    > = [];

    while (this.match(TokenType.WHEN)) {
      const condition = this.parseExpression();
      this.consume(TokenType.THEN, "Expected 'THEN' after CASE WHEN condition");
      const result = this.parseExpression();
      whenClauses.push({ condition, result });
    }

    if (whenClauses.length === 0) {
      throw this.error("CASE expression requires at least one WHEN clause");
    }

    let elseResult: AST.Expression | undefined;
    if (this.match(TokenType.ELSE)) {
      elseResult = this.parseExpression();
    }

    this.consume(TokenType.END, "Expected 'END' to close CASE expression");

    return { kind: "CaseExpression", whenClauses, elseResult };
  }

  private parseOrExpression(): AST.Expression {
    let expr = this.parseAndExpression();

    while (this.match(TokenType.OR)) {
      const right = this.parseAndExpression();
      expr = AST.createBinaryOp("OR", expr, right);
    }

    // EdgeQL has no `xor` (neither does Gel); `!=` on two booleans is exclusive or.
    if (this.check(TokenType.IDENT) && this.peek().value.toLowerCase() === "xor") {
      const token = this.peek();
      throw new SyntaxError("'xor' is not an operator in EdgeQL", {
        hint: "For exactly one of two conditions, compare them as booleans: (exists .a) != (exists .b)",
        location: { column: token.column, line: token.line, offset: token.offset }
      });
    }

    return expr;
  }

  private parseAndExpression(): AST.Expression {
    let expr = this.parseNotExpression();

    while (this.match(TokenType.AND)) {
      const right = this.parseNotExpression();
      expr = AST.createBinaryOp("AND", expr, right);
    }

    return expr;
  }

  private parseNotExpression(): AST.Expression {
    if (this.match(TokenType.NOT)) {
      const operand = this.parseNotExpression();
      return AST.createUnaryOp("NOT", operand);
    }

    return this.parseLikeExpression();
  }

  private parseLikeExpression(): AST.Expression {
    let expr = this.parseInExpression();

    while (true) {
      if (this.match(TokenType.LIKE)) {
        const right = this.parseInExpression();
        expr = AST.createBinaryOp("LIKE", expr, right);
      } else if (this.match(TokenType.ILIKE)) {
        const right = this.parseInExpression();
        expr = AST.createBinaryOp("ILIKE", expr, right);
      } else if (this.check(TokenType.NOT) && [TokenType.LIKE, TokenType.ILIKE].includes(this.tokens[this.current + 1]?.type)) {
        // `not like` / `not ilike`: the negated match.
        this.advance();
        const op = this.advance().type === TokenType.LIKE ? "NOT LIKE" : "NOT ILIKE";
        expr = AST.createBinaryOp(op, expr, this.parseInExpression());
      } else {
        break;
      }
    }

    return expr;
  }

  private parseInExpression(): AST.Expression {
    let expr = this.parseIsExpression();

    if (this.match(TokenType.IN)) {
      const right = this.parseIsExpression();
      expr = AST.createBinaryOp("IN", expr, right);
    } else if (this.match(TokenType.NOT)) {
      if (this.match(TokenType.IN)) {
        const right = this.parseIsExpression();
        expr = AST.createBinaryOp("NOT IN", expr, right);
      } else {
        // Put back the NOT token
        this.current--;
      }
    }

    return expr;
  }

  private parseIsExpression(): AST.Expression {
    let expr = this.parseComparisonExpression();

    if (this.match(TokenType.IS)) {
      if (this.match(TokenType.NOT)) {
        const right = this.parseComparisonExpression();
        expr = AST.createBinaryOp("IS NOT", expr, right);
      } else {
        const right = this.parseComparisonExpression();
        expr = AST.createBinaryOp("IS", expr, right);
      }
    }

    return expr;
  }

  private parseComparisonExpression(): AST.Expression {
    let expr = this.parseCoalesceExpression();

    while (true) {
      if (this.match(TokenType.EQUALS)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("=", expr, right);
      } else if (this.match(TokenType.NOTEQUALS)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("!=", expr, right);
      } else if (this.match(TokenType.LESS)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("<", expr, right);
      } else if (this.match(TokenType.GREATER)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp(">", expr, right);
      } else if (this.match(TokenType.LESSEQ)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("<=", expr, right);
      } else if (this.match(TokenType.GREATEREQ)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp(">=", expr, right);
      } else if (this.match(TokenType.NOTDISTINCTFROM)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("?=", expr, right);
      } else if (this.match(TokenType.DISTINCTFROM)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("?!=", expr, right);
      } else if (this.match(TokenType.LIKE)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("LIKE", expr, right);
      } else if (this.match(TokenType.ILIKE)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("ILIKE", expr, right);
      } else if (this.match(TokenType.IN)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("IN", expr, right);
      } else if (this.match(TokenType.IS)) {
        if (this.match(TokenType.NOT)) {
          const right = this.parseCoalesceExpression();
          expr = AST.createBinaryOp("IS NOT", expr, right);
        } else {
          const right = this.parseCoalesceExpression();
          expr = AST.createBinaryOp("IS", expr, right);
        }
      } else if (this.match(TokenType.RANGE_CONTAINS)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("@>", expr, right);
      } else if (this.match(TokenType.RANGE_CONTAINED_BY)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("<@", expr, right);
      } else if (this.match(TokenType.RANGE_OVERLAPS)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("&&", expr, right);
      } else if (this.match(TokenType.RANGE_ADJACENT)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("-|-", expr, right);
      } else if (this.match(TokenType.TILDE)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("~", expr, right);
      } else if (this.match(TokenType.REGEX_NOT_MATCH)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("!~", expr, right);
      } else if (this.match(TokenType.REGEX_IMATCH)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("~*", expr, right);
      } else if (this.match(TokenType.REGEX_NOT_IMATCH)) {
        const right = this.parseCoalesceExpression();
        expr = AST.createBinaryOp("!~*", expr, right);
      } else {
        break;
      }
    }

    return expr;
  }

  private parseCoalesceExpression(): AST.Expression {
    let expr = this.parseConcatExpression();

    while (this.match(TokenType.COALESCE)) {
      const right = this.parseConcatExpression();
      expr = AST.createBinaryOp("??", expr, right);
    }

    return expr;
  }

  private parseConcatExpression(): AST.Expression {
    let expr = this.parseBitwiseExpression();

    while (this.match(TokenType.CONCAT)) {
      const right = this.parseBitwiseExpression();
      expr = AST.createBinaryOp("++", expr, right);
    }

    return expr;
  }

  private parseBitwiseExpression(): AST.Expression {
    let expr = this.parseAdditiveExpression();

    while (true) {
      if (this.match(TokenType.AMPERSAND)) {
        const right = this.parseAdditiveExpression();
        expr = AST.createBinaryOp("&", expr, right);
      } else if (this.match(TokenType.PIPE)) {
        const right = this.parseAdditiveExpression();
        expr = AST.createBinaryOp("|", expr, right);
      } else if (this.match(TokenType.LSHIFT)) {
        const right = this.parseAdditiveExpression();
        expr = AST.createBinaryOp("<<", expr, right);
      } else if (this.match(TokenType.RSHIFT)) {
        const right = this.parseAdditiveExpression();
        expr = AST.createBinaryOp(">>", expr, right);
      } else {
        break;
      }
    }

    return expr;
  }

  private parseAdditiveExpression(): AST.Expression {
    let expr = this.parseMultiplicativeExpression();

    while (true) {
      if (this.match(TokenType.PLUS)) {
        const right = this.parseMultiplicativeExpression();
        expr = AST.createBinaryOp("+", expr, right);
      } else if (this.match(TokenType.MINUS)) {
        const right = this.parseMultiplicativeExpression();
        expr = AST.createBinaryOp("-", expr, right);
      } else {
        break;
      }
    }

    return expr;
  }

  private parseMultiplicativeExpression(): AST.Expression {
    let expr = this.parsePowerExpression();

    while (true) {
      if (this.match(TokenType.STAR)) {
        const right = this.parsePowerExpression();
        expr = AST.createBinaryOp("*", expr, right);
      } else if (this.match(TokenType.SLASH)) {
        const right = this.parsePowerExpression();
        expr = AST.createBinaryOp("/", expr, right);
      } else if (this.match(TokenType.FLOORDIV)) {
        const right = this.parsePowerExpression();
        expr = AST.createBinaryOp("//", expr, right);
      } else if (this.match(TokenType.PERCENT)) {
        const right = this.parsePowerExpression();
        expr = AST.createBinaryOp("%", expr, right);
      } else {
        break;
      }
    }

    return expr;
  }

  private parsePowerExpression(): AST.Expression {
    const expr = this.parseUnaryExpression();

    // EdgeQL has no `**` (neither does Gel); PostgreSQL has none either.
    if (this.check(TokenType.POW)) {
      const token = this.peek();
      throw new SyntaxError("'**' is not an operator in EdgeQL; use '^' for exponentiation", {
        location: { column: token.column, line: token.line, offset: token.offset }
      });
    }

    return expr;
  }

  private parseUnaryExpression(): AST.Expression {
    if (this.match(TokenType.PLUS)) {
      const operand = this.parseUnaryExpression();
      return AST.createUnaryOp("+", operand);
    }

    if (this.match(TokenType.MINUS)) {
      const operand = this.parseUnaryExpression();
      return AST.createUnaryOp("-", operand);
    }

    if (this.match(TokenType.DISTINCT)) {
      const operand = this.parseUnaryExpression();
      return AST.createUnaryOp("DISTINCT", operand);
    }

    if (this.match(TokenType.EXISTS)) {
      const operand = this.parseUnaryExpression();
      return AST.createUnaryOp("EXISTS", operand);
    }

    if (this.match(TokenType.DETACHED)) {
      const operand = this.parseUnaryExpression();
      return AST.createUnaryOp("DETACHED", operand);
    }

    if (this.match(TokenType.TILDE)) {
      const operand = this.parseUnaryExpression();
      return AST.createUnaryOp("~", operand);
    }

    return this.parseCaretPowerExpression();
  }

  /**
   * Gel's power operator, `a ^ b`: tighter than unary minus (`-2 ^ 2` is
   * -(2 ^ 2)) and right-associative (`2 ^ 3 ^ 2` is 2 ^ 9); its exponent may
   * be negated (`2 ^ -1`).
   */
  private parseCaretPowerExpression(): AST.Expression {
    const base = this.parsePostfixExpression();
    if (this.match(TokenType.CARET)) {
      return AST.createBinaryOp("^", base, this.parseUnaryExpression());
    }
    return base;
  }

  private parsePostfixExpression(): AST.Expression {
    // Where a rooted path (`User.posts`) starts: its first step's span.
    const rootSpan = this.spanOf(this.peek());
    let expr = this.parsePrimaryExpression();

    while (true) {
      // Property or link access
      if (this.match(TokenType.DOT)) {
        // Check for numeric tuple index access (e.g., .0, .1, .2)
        if (this.check(TokenType.INTEGER)) {
          const indexToken = this.advance();
          const index = parseInt(indexToken.value);
          expr = {
            kind: "TupleAccessExpr",
            tuple: expr,
            accessType: "index",
            index
          };
        } else if (
          (expr.kind === "TupleExpr" || expr.kind === "NamedTuple" ||
            expr.kind === "TupleAccessExpr" || expr.kind === "IndexExpression" ||
            (expr.kind === "TypeCast" && expr.type.name.parts.at(-1) === "tuple")) &&
          (this.check(TokenType.IDENT) || this.check(TokenType.BACKTICK_IDENT))
        ) {
          // Named tuple field access (e.g., (name := 'foo').name, [(n := 1)][0].n)
          const fieldName = this.parseIdentifier().name;
          expr = {
            kind: "TupleAccessExpr",
            tuple: expr,
            accessType: "name",
            fieldName
          };
        } else {
          const step = this.parsePathStep();

          // Convert to path if not already
          if (expr.kind === "Path") {
            expr.steps.push(step);
          } else if (expr.kind === "Identifier" || expr.kind === "TypeName") {
            // Convert identifier/typename to path
            const firstStep: AST.PathStep = {
              kind: "PathStep",
              type: "property",
              name: expr.kind === "Identifier" ?
                expr.name :
                expr.name.parts.join("::"),
              optional: false,
              span: rootSpan
            };
            expr = { ...AST.createPath([firstStep, step]), rooted: true };
          } else {
            expr = this.pathOffExpression(expr, step);
          }
        }
      } // Backward link
      else if (this.match(TokenType.BACKLINK)) {
        const span = this.spanOf(this.previous());
        const name = this.parseIdentifier().name;

        let filter: AST.Expression | undefined;
        if (this.match(TokenType.LBRACKET)) {
          // Type filter like .<owner[IS Issue]
          if (this.match(TokenType.IS)) {
            filter = this.parseTypeName();
          } else {
            filter = this.parseExpression();
          }
          this.consume(TokenType.RBRACKET, "Expected ']'");
        }

        const step: AST.PathStep = {
          kind: "PathStep",
          type: "backlink",
          name,
          filter,
          span
        };

        if (expr.kind === "Path") {
          expr.steps.push(step);
        } else if (expr.kind === "Identifier" || expr.kind === "TypeName") {
          // `User.<author[is Post]`: the backlink starts from `User`.
          const rootStep: AST.PathStep = {
            kind: "PathStep",
            type: "property",
            name: expr.kind === "Identifier" ? expr.name : expr.name.parts.join("::"),
            optional: false,
            span: rootSpan
          };
          expr = { ...AST.createPath([rootStep, step]), rooted: true };
        } else if (this.pathsOffExpressions.has(expr)) {
          expr = this.pathOffExpression(expr, step);
        } else {
          expr = AST.createPath([step]);
        }
      } // Link property access with @
      else if (this.match(TokenType.AT)) {
        // `.members@role` (after a link step) or a bare `@role` (the primary
        // expression parser starts it as an empty path).
        const propName = this.parseIdentifier().name;
        if (expr.kind !== "Path") {
          throw this.error(`Link property '@${propName}' must follow a link path (e.g. '.members@${propName}') or stand alone inside a link's shape`);
        }
        expr.steps.push({ kind: "PathStep", type: "link_property", name: propName });
      } // Function call
      else if (this.match(TokenType.LPAREN)) {
        // Where the call starts: its name (the token before `(` when the name has no span).
        const callSpan = expr.span ?? this.spanOf(this.tokens[this.current - 2]);
        const args = this.parseFunctionArguments();
        this.consume(TokenType.RPAREN, "Expected ')'");

        let funcName: AST.QualifiedName;
        if (expr.kind === "Identifier") {
          funcName = AST.createQualifiedName([expr.name]);
        } else if (expr.kind === "Path") {
          // Convert path to qualified name for function call
          const parts = expr.steps.map(s => s.name);
          funcName = AST.createQualifiedName(parts);
        } else if (expr.kind === "TypeName") {
          // Qualified name parsed as TypeName (e.g., schema::types)
          funcName = expr.name;
        } else {
          throw this.error("Invalid function call");
        }

        // Check for OVER clause (window function)
        if (this.check(TokenType.OVER)) {
          expr = this.parseWindowFunctionCall(funcName, args);
        } else {
          expr = { ...AST.createFunctionCall(funcName, args), span: callSpan };
        }
      } // Type intersection [IS Type] or array/set indexing
      else if (this.match(TokenType.LBRACKET)) {
        // Check for [IS Type] type intersection
        if (this.match(TokenType.IS)) {
          const typeName = this.parseTypeName();
          this.consume(
            TokenType.RBRACKET,
            "Expected ']' after type intersection"
          );

          const typeIntersectionStep: AST.PathStep = {
            kind: "PathStep",
            type: "type_intersection",
            name: typeName.name.parts.join("::")
          };

          // Convert to path if not already
          if (expr.kind === "Path") {
            expr.steps.push(typeIntersectionStep);
          } else if (expr.kind === "Identifier" || expr.kind === "TypeName") {
            const firstName = expr.kind === "Identifier" ?
              expr.name :
              expr.name.parts.join("::");
            const firstStep: AST.PathStep = {
              kind: "PathStep",
              type: "property",
              name: firstName,
              optional: false,
              span: rootSpan
            };
            expr = { ...AST.createPath([firstStep, typeIntersectionStep]), rooted: true };
          } else {
            throw this.error(
              "Cannot apply type intersection to this expression"
            );
          }
        } else {
          // Index or slice expression: expr[n] or expr[a:b]
          if (this.check(TokenType.COLON)) {
            // [:b] or [:]
            this.advance(); // consume ':'
            if (this.check(TokenType.RBRACKET)) {
              this.advance();
              expr = AST.createSliceExpression(expr);
            } else {
              const end = this.parseExpression();
              this.consume(TokenType.RBRACKET, "Expected ']'");
              expr = AST.createSliceExpression(expr, undefined, end);
            }
          } else {
            const first = this.parseExpression();
            if (this.check(TokenType.COLON)) {
              // [a:b] or [a:]
              this.advance(); // consume ':'
              if (this.check(TokenType.RBRACKET)) {
                this.advance();
                expr = AST.createSliceExpression(expr, first);
              } else {
                const end = this.parseExpression();
                this.consume(TokenType.RBRACKET, "Expected ']'");
                expr = AST.createSliceExpression(expr, first, end);
              }
            } else {
              // [n] — plain index
              this.consume(TokenType.RBRACKET, "Expected ']'");
              expr = AST.createIndexExpression(expr, first);
            }
          }
        }
      } // Shape (only if not skipping)
      else if (!this.skipShapeInPostfix && this.check(TokenType.LBRACE)) {
        const shape = this.parseShape();
        expr = { kind: "ShapeExpr", expr, shape };
      } else {
        break;
      }
    }

    return expr;
  }

  /**
   * A path off an expression that is not itself a path — `(select .teams
   * order by .name limit 1).name`, `assert_single(.teams).name` — as the
   * select it means, `(with __path_root__ := <expr> select
   * __path_root__.name)`: the path from each object the expression yields.
   * A further step (`(…).a.b`) extends the same path.
   */
  private pathOffExpression(root: AST.Expression, step: AST.PathStep): AST.Expression {
    const existing = this.pathsOffExpressions.get(root);
    if (existing) {
      existing.steps.push(step);
      return root;
    }
    const name = "__path_root__";
    const path: AST.Path = { ...AST.createPath([{ kind: "PathStep", name, optional: false, type: "property" }, step]), rooted: true };
    const select: AST.Subquery = {
      kind: "Subquery",
      query: {
        bindings: [{ kind: "WithBinding", name: AST.createIdentifier(name), value: root }],
        body: { distinct: false, expr: path, kind: "SelectQuery" },
        kind: "WithBlock"
      }
    };
    this.pathsOffExpressions.set(select, path);
    return select;
  }

  private parsePathStep(): AST.PathStep {
    const span = this.spanOf(this.peek());
    const name = this.parseIdentifier().name;

    let optional = false;
    if (this.match(TokenType.OPTIONALLINK)) {
      optional = true;
    }

    return {
      kind: "PathStep",
      type: "property",
      name,
      optional,
      span
    };
  }

  private parsePrimaryExpression(): AST.Expression {
    // CASE ... WHEN ... THEN ... ELSE ... END (P1-05)
    if (this.match(TokenType.CASE)) {
      return this.parseCaseExpression();
    }

    // Literals
    if (this.check(TokenType.STRING)) {
      const value = this.advance().value;
      return AST.createLiteral("string", value);
    }

    if (this.check(TokenType.INTEGER)) {
      const value = this.advance().value;
      const parsed = parseInt(value);
      // An int64 past 2^53 keeps its digits as text; a number would round it.
      return AST.createLiteral("integer", Number.isSafeInteger(parsed) ? parsed : value);
    }

    if (this.check(TokenType.FLOAT)) {
      const value = this.advance().value;
      return AST.createLiteral("float", parseFloat(value));
    }

    if (this.check(TokenType.BIGINT)) {
      return AST.createLiteral("bigint", this.advance().value);
    }

    if (this.check(TokenType.DECIMAL)) {
      return AST.createLiteral("decimal", this.advance().value);
    }

    if (this.check(TokenType.BOOLEAN)) {
      const value = this.advance().value === "true";
      return AST.createLiteral("boolean", value);
    }

    if (this.check(TokenType.BYTES)) {
      const value = this.advance().value;
      return AST.createLiteral("bytes", value);
    }

    if (this.match(TokenType.EMPTY)) {
      return AST.createLiteral("empty", null);
    }

    // Parameters
    if (this.check(TokenType.PARAMETER)) {
      const name = this.advance().value;
      return AST.createParameter(name);
    }

    // Type cast <type>expr. The operand is the full postfix expression —
    // `<str>item['k']` is `<str>(item['k'])`, and `<str>f(x)` / `<str>.a.b`
    // parse — and stops at the first operator: `<str>x ++ 'a'` is
    // `(<str>x) ++ 'a'`. Gel's P_TYPECAST sits below P_BRACKET, P_PAREN and
    // P_DOT and above every operator. An operand that starts with a prefix
    // operator is that operator's whole expression, as in Gel's grammar:
    // `<int64>-7 + 1` is `(<int64>(-7)) + 1` and `<bool>not .a = 1` is
    // `<bool>(not (.a = 1))`.
    if (this.match(TokenType.LESS)) {
      // Cardinality modifier: `<optional str>$x` may be bound to null / left
      // out; `<required str>$x` may not.
      let cardinality: AST.Cardinality | undefined;
      if (this.check(TokenType.OPTIONAL) || this.check(TokenType.REQUIRED)) {
        cardinality = { kind: "Cardinality", required: this.advance().type === TokenType.REQUIRED };
      }

      const type = this.parseTypeName();
      this.consume(TokenType.GREATER, "Expected '>' after type");

      const expr = this.check(TokenType.NOT) ?
        this.parseNotExpression() :
        CAST_PREFIX_OPERATORS.some(op => this.check(op)) ?
        this.parseUnaryExpression() :
        this.parsePostfixExpression();
      return cardinality ? { kind: "TypeCast", type, expr, cardinality } : { kind: "TypeCast", type, expr };
    }

    // Parenthesized expression or tuple
    if (this.match(TokenType.LPAREN)) {
      // Empty tuple
      if (this.check(TokenType.RPAREN)) {
        this.advance();
        return { kind: "TupleExpr", elements: [] };
      }

      // Check if it's a named tuple
      const checkpoint = this.current;
      if (this.check(TokenType.IDENT)) {
        this.advance();
        if (this.match(TokenType.ASSIGN)) {
          // Named tuple
          this.current = checkpoint;
          return this.parseNamedTuple();
        } else {
          // Regular expression
          this.current = checkpoint;
        }
      }

      const firstExpr = this.parseSetExpression();

      // Check if it's a tuple
      if (this.match(TokenType.COMMA)) {
        const elements = [firstExpr];

        do {
          if (this.check(TokenType.RPAREN)) {
            break; // Allow trailing comma
          }
          elements.push(this.parseSetExpression());
        } while (this.match(TokenType.COMMA));

        this.consume(TokenType.RPAREN, "Expected ')'");
        return { kind: "TupleExpr", elements };
      }

      this.consume(TokenType.RPAREN, "Expected ')'");

      // Parenthesized expression is just the expression itself

      return firstExpr;
    }

    // Set literal
    if (this.match(TokenType.LBRACE)) {
      // Where the literal starts: its `{`.
      const span = this.spanOf(this.previous());
      const elements: AST.Expression[] = [];

      while (!this.check(TokenType.RBRACE) && !this.isAtEnd()) {
        elements.push(this.parseExpression());

        if (!this.match(TokenType.COMMA)) {
          break;
        }
      }

      this.consume(TokenType.RBRACE, "Expected '}'");
      return { elements, kind: "SetExpr", span };
    }

    // Array literal
    if (this.match(TokenType.LBRACKET)) {
      const elements: AST.Expression[] = [];

      while (!this.check(TokenType.RBRACKET) && !this.isAtEnd()) {
        elements.push(this.parseExpression());

        if (!this.match(TokenType.COMMA)) {
          break;
        }
      }

      this.consume(TokenType.RBRACKET, "Expected ']'");
      return { kind: "ArrayExpr", elements };
    }

    // INTROSPECT
    if (this.match(TokenType.INTROSPECT)) {
      const type = this.parseTypeName();
      return { kind: "Introspection", type };
    }

    // GLOBAL reference (e.g., global current_user_id, global default::current_user_id)
    if (this.match(TokenType.GLOBAL)) {
      const firstName = this.parseIdentifier().name;

      // Check for qualified name: module::name
      if (this.match(TokenType.NAMESPACE)) {
        const globalName = this.parseIdentifier().name;
        return AST.createGlobalRef(globalName, firstName);
      }

      return AST.createGlobalRef(firstName);
    }

    // TYPEOF
    if (this.match(TokenType.TYPEOF)) {
      const expr = this.parsePrimaryExpression();
      const name = AST.createQualifiedName(["typeof"]);
      return AST.createFunctionCall(name, [
        { kind: "FunctionArg", value: expr }
      ]);
    }

    // Keyword used as namespace prefix (e.g., schema::types())
    // When a keyword like SCHEMA is followed by ::, treat it as a qualified
    // name rather than a keyword so that schema::get_type() etc. parse correctly.
    if (
      this.check(TokenType.SCHEMA) &&
      this.current + 1 < this.tokens.length &&
      this.tokens[this.current + 1].type === TokenType.NAMESPACE
    ) {
      const parts: string[] = [];
      parts.push(this.advance().value.toLowerCase());

      while (this.match(TokenType.NAMESPACE)) {
        parts.push(this.parseIdentifier().name);
      }

      return AST.createTypeName(parts);
    }

    // RANGE keyword used as a function name (e.g., range(1, 10))
    // When RANGE is followed by '(', treat it as an identifier for function calls
    // and other range-related function names that start with 'range_'.
    if (this.check(TokenType.RANGE)) {
      const value = this.advance().value.toLowerCase();
      return AST.createIdentifier(value);
    }

    // A group in expression position: `select (group User by .role) { … }`.
    // `group` is a soft keyword (checkIdentLike), so this comes first; a
    // group's subject is a name or a parenthesized query.
    const next = this.tokens[this.current + 1]?.type;
    if (this.check(TokenType.GROUP) && (next === TokenType.IDENT || next === TokenType.LPAREN)) {
      return { kind: "Subquery", query: this.parseGroupQuery() };
    }

    // Type name or identifier (also accepts soft keywords like `type`)
    if (this.checkIdentLike()) {
      const parts: string[] = [];
      const span = this.spanOf(this.peek());

      parts.push(this.parseIdentifier().name);

      while (this.match(TokenType.NAMESPACE)) {
        parts.push(this.parseIdentifier().name);
      }

      // Check if it's a type name (starts with uppercase or is qualified)
      if (parts.length > 1 || (/^[A-Z]/.test(parts[0]) && !this.boundNames.includes(parts[0]))) {
        return { ...AST.createTypeName(parts), span };
      }

      return AST.createIdentifier(parts[0]);
    }

    // Path starting with . (relative path)
    if (this.check(TokenType.DOT)) {
      // Create a path starting with the current object
      return AST.createPath([]);
    }

    // Link property path `@prop` (completed in parsePostfixExpression)
    if (this.check(TokenType.AT)) {
      return AST.createPath([]);
    }

    // Backward link path starting with .<
    if (this.check(TokenType.BACKLINK)) {
      // Will be handled in parsePostfixExpression
      return AST.createPath([]);
    }

    // Subquery (SELECT, INSERT, etc. in expression position)
    if (
      this.check(TokenType.SELECT) || this.check(TokenType.INSERT) ||
      this.check(TokenType.UPDATE) || this.check(TokenType.DELETE) ||
      this.check(TokenType.FOR) || this.check(TokenType.WITH)
    ) {
      const query = this.parseQuery();
      return { kind: "Subquery", query };
    }

    throw this.error(`Unexpected token: ${this.peek().value}`);
  }

  private parseNamedTuple(): AST.NamedTuple {
    const elements: AST.NamedTupleElement[] = [];

    do {
      if (this.check(TokenType.RPAREN)) {
        break;
      }

      const name = this.parseIdentifier().name;
      this.consume(TokenType.ASSIGN, "Expected ':=' in named tuple");
      const value = this.parseSetExpression();

      elements.push({ kind: "NamedTupleElement", name, value });
    } while (this.match(TokenType.COMMA));

    this.consume(TokenType.RPAREN, "Expected ')'");

    return { kind: "NamedTuple", elements };
  }

  private parseFunctionArguments(): AST.FunctionArg[] {
    const args: AST.FunctionArg[] = [];

    if (this.check(TokenType.RPAREN)) {
      return args;
    }

    do {
      // Check for named argument
      let name: string | undefined;
      const checkpoint = this.current;

      if (this.check(TokenType.IDENT)) {
        const ident = this.advance();
        if (this.match(TokenType.ASSIGN)) {
          name = ident.value;
        } else {
          this.current = checkpoint;
        }
      }

      let value = this.parseSetExpression();

      // `count(User filter .active)`: an argument may carry a select's
      // clauses, and is then the set that select yields.
      if (
        this.check(TokenType.FILTER) || this.check(TokenType.ORDER) ||
        this.check(TokenType.OFFSET) || this.check(TokenType.LIMIT)
      ) {
        const shaped = value.kind === "ShapeExpr" ? value : undefined;
        value = {
          kind: "Subquery",
          query: {
            kind: "SelectQuery",
            distinct: false,
            expr: shaped ? shaped.expr : value,
            shape: shaped?.shape,
            ...this.parseSelectClauses()
          }
        };
      }

      args.push({ kind: "FunctionArg", name, value });
    } while (this.match(TokenType.COMMA));

    return args;
  }

  private parseWindowFunctionCall(
    name: AST.QualifiedName,
    args: AST.FunctionArg[]
  ): AST.WindowFunctionCall {
    this.consume(TokenType.OVER, "Expected 'OVER'");
    this.consume(TokenType.LPAREN, "Expected '(' after OVER");

    const over = this.parseWindowOverClause();

    this.consume(TokenType.RPAREN, "Expected ')' to close OVER clause");

    return {
      kind: "WindowFunctionCall",
      name,
      args,
      over
    };
  }

  private parseWindowOverClause(): AST.WindowOverClause {
    let partitionBy: AST.Expression[] | undefined;
    let orderBy: AST.OrderByClause[] | undefined;
    let frame: AST.WindowFrameClause | undefined;

    // Parse PARTITION BY
    if (this.check(TokenType.PARTITION)) {
      this.advance(); // consume PARTITION
      this.consume(TokenType.BY, "Expected 'BY' after 'PARTITION'");

      partitionBy = [];
      do {
        partitionBy.push(this.parseExpression());
      } while (this.match(TokenType.COMMA));
    }

    // Parse ORDER BY
    if (this.match(TokenType.ORDER)) {
      this.consume(TokenType.BY, "Expected 'BY' after 'ORDER'");
      orderBy = this.parseOrderByList();
    }

    // Parse frame spec: ROWS|RANGE|GROUPS BETWEEN ... AND ...
    if (
      this.check(TokenType.ROWS) || this.check(TokenType.RANGE) ||
      this.check(TokenType.GROUPS)
    ) {
      const modeToken = this.advance();
      const mode = modeToken.value.toUpperCase() as "ROWS" | "RANGE" | "GROUPS";

      if (this.match(TokenType.BETWEEN)) {
        const start = this.parseFrameBound();
        this.consume(TokenType.AND, "Expected 'AND' in frame spec");
        const end = this.parseFrameBound();

        frame = {
          kind: "WindowFrameClause",
          mode,
          start,
          end
        };
      } else {
        // Single bound (no BETWEEN): e.g., ROWS UNBOUNDED PRECEDING
        const start = this.parseFrameBound();

        frame = {
          kind: "WindowFrameClause",
          mode,
          start
        };
      }

      // Parse optional EXCLUDE clause
      if (
        frame && this.check(TokenType.IDENT) &&
        this.peek().value.toLowerCase() === "exclude"
      ) {
        this.advance(); // consume "exclude"

        if (this.check(TokenType.CURRENT)) {
          this.advance(); // consume CURRENT
          // expect ROW as identifier
          if (
            this.check(TokenType.IDENT) &&
            this.peek().value.toLowerCase() === "row"
          ) {
            this.advance();
            frame.exclude = "CURRENT ROW";
          } else {
            throw this.error("Expected 'ROW' after 'CURRENT' in EXCLUDE");
          }
        } else if (this.check(TokenType.GROUP)) {
          this.advance();
          frame.exclude = "GROUP";
        } else if (this.check(TokenType.IDENT)) {
          const val = this.peek().value.toLowerCase();
          if (val === "ties") {
            this.advance();
            frame.exclude = "TIES";
          } else if (val === "no") {
            this.advance();
            // expect "others" as identifier
            if (
              this.check(TokenType.IDENT) &&
              this.peek().value.toLowerCase() === "others"
            ) {
              this.advance();
              frame.exclude = "NO OTHERS";
            } else {
              throw this.error(
                "Expected 'OTHERS' after 'NO' in EXCLUDE"
              );
            }
          } else {
            throw this.error(
              "Expected 'CURRENT ROW', 'GROUP', 'TIES', or 'NO OTHERS' after 'EXCLUDE'"
            );
          }
        } else {
          throw this.error(
            "Expected 'CURRENT ROW', 'GROUP', 'TIES', or 'NO OTHERS' after 'EXCLUDE'"
          );
        }
      }
    }

    return {
      kind: "WindowOverClause",
      partitionBy,
      orderBy,
      frame
    };
  }

  private parseFrameBound(): AST.FrameBound {
    // UNBOUNDED PRECEDING
    if (this.check(TokenType.UNBOUNDED)) {
      this.advance();
      if (this.check(TokenType.PRECEDING)) {
        this.advance();
        return { kind: "FrameBound", type: "UNBOUNDED PRECEDING" };
      }
      if (this.check(TokenType.FOLLOWING)) {
        this.advance();
        return { kind: "FrameBound", type: "UNBOUNDED FOLLOWING" };
      }
      throw this.error("Expected 'PRECEDING' or 'FOLLOWING' after 'UNBOUNDED'");
    }

    // CURRENT ROW
    if (this.check(TokenType.CURRENT)) {
      this.advance();
      // Expect ROW as an identifier
      if (
        this.check(TokenType.IDENT) &&
        this.peek().value.toLowerCase() === "row"
      ) {
        this.advance();
        return { kind: "FrameBound", type: "CURRENT ROW" };
      }
      throw this.error("Expected 'ROW' after 'CURRENT'");
    }

    // <N> PRECEDING or <N> FOLLOWING
    const offset = this.parseExpression();
    if (this.check(TokenType.PRECEDING)) {
      this.advance();
      return { kind: "FrameBound", type: "OFFSET PRECEDING", offset };
    }
    if (this.check(TokenType.FOLLOWING)) {
      this.advance();
      return { kind: "FrameBound", type: "OFFSET FOLLOWING", offset };
    }

    throw this.error(
      "Expected 'PRECEDING', 'FOLLOWING', 'CURRENT ROW', or 'UNBOUNDED' in frame bound"
    );
  }

  private parseSubquery(): AST.Subquery {
    this.consume(TokenType.LPAREN, "Expected '('");
    const query = this.parseQuery();
    this.consume(TokenType.RPAREN, "Expected ')'");

    return { kind: "Subquery", query };
  }

  /**
   * True when the current token can stand in for an identifier — IDENT,
   * BACKTICK_IDENT, or a soft keyword (in KEYWORDS but not RESERVED_KEYWORDS).
   * Soft keywords like `type`, `schema`, `module` keep structural meaning in
   * SDL/DDL contexts but should still parse as field names in shapes like
   * `select X { type }`.
   */
  private checkIdentLike(): boolean {
    if (this.check(TokenType.IDENT) || this.check(TokenType.BACKTICK_IDENT)) {
      return true;
    }
    const tok = this.peek();
    const lower = tok.value?.toLowerCase();
    return !!lower && KEYWORDS.has(lower) && !RESERVED_KEYWORDS.has(lower);
  }

  private parseIdentifier(): AST.Identifier {
    if (this.check(TokenType.IDENT)) {
      const name = this.advance().value;
      return AST.createIdentifier(name, false);
    }

    if (this.check(TokenType.BACKTICK_IDENT)) {
      const name = this.advance().value;
      return AST.createIdentifier(name, true);
    }

    // Accept soft keywords (e.g. `type`) so they can appear as field names.
    if (this.checkIdentLike()) {
      const name = this.advance().value;
      return AST.createIdentifier(name, false);
    }

    throw this.error(`Expected identifier, got ${this.peek().value}`);
  }

  private parseTypeName(): AST.TypeName {
    const parts: string[] = [];

    parts.push(this.parseIdentifier().name);

    while (this.match(TokenType.NAMESPACE)) {
      parts.push(this.parseIdentifier().name);
    }

    // `std::int64` is `int64`: the compiler's type maps know the bare names only.
    const typeName = AST.createTypeName(stripStdModule(parts));

    // Generic type arguments: e.g., array<str>, tuple<str, int64>. We
    // recurse via parseTypeName so nested generics (array<array<str>>)
    // also work. The lexer collapses `>>` into a single RSHIFT token,
    // so when the inner generic ends with a doubled `>` we split it
    // into two GREATERs in-place via consumeGenericClose().
    if (this.match(TokenType.LESS)) {
      const subtypes: AST.TypeName[] = [];
      subtypes.push(this.parseTypeArgument());
      while (this.match(TokenType.COMMA)) {
        subtypes.push(this.parseTypeArgument());
      }
      this.consumeGenericClose();
      typeName.subtypes = subtypes;
    }

    return typeName;
  }

  /**
   * Parse a single generic type argument. Named-tuple fields carry a
   * `label: Type` prefix (e.g. `tuple<name: str, url: str>`); the label is
   * stashed on the resulting TypeName so the compiler can round-trip the
   * full type string. Positional arguments (`tuple<str, str>`, array element
   * types) have no label and parse as a plain type name.
   */
  private parseTypeArgument(): AST.TypeName {
    // Soft keywords (e.g. `when`) are field names here too, as they are in
    // named tuple literals and paths.
    if (this.checkIdentLike() && this.checkNext(TokenType.COLON)) {
      const fieldName = this.advance().value;
      this.advance(); // consume ':'
      const type = this.parseTypeName();
      type.fieldName = fieldName;
      return type;
    }

    return this.parseTypeName();
  }

  /**
   * Consume the closing `>` of a generic type argument list. Accepts
   * either GREATER or RSHIFT (the lexer fuses two consecutive `>`
   * characters into one RSHIFT). When we see RSHIFT we rewrite it to
   * a GREATER token in place and leave the cursor on it, so the
   * surrounding context (typically another generic or a type cast's
   * own closing `>`) consumes the second half normally.
   */
  private consumeGenericClose(): void {
    if (this.check(TokenType.GREATER)) {
      this.advance();
      return;
    }
    if (this.check(TokenType.RSHIFT)) {
      // Split `>>` → consume one `>` here, leave a synthetic GREATER
      // for the outer consumer.
      const tok = this.peek();
      this.tokens[this.current] = {
        ...tok,
        type: TokenType.GREATER,
        value: ">"
      };
      return;
    }
    throw this.error("Expected '>' to close generic type arguments");
  }

  // Utility methods
  private match(...types: TokenType[]): boolean {
    for (const type of types) {
      if (this.check(type)) {
        this.advance();
        return true;
      }
    }
    return false;
  }

  private check(type: TokenType): boolean {
    if (this.isAtEnd()) {
      return false;
    }
    return this.peek().type === type;
  }

  /** Lookahead one token past the cursor without consuming. */
  private checkNext(type: TokenType): boolean {
    const next = this.tokens[this.current + 1];
    return next !== undefined && next.type === type;
  }

  private advance(): Token {
    if (!this.isAtEnd()) {
      this.current++;
    }
    return this.previous();
  }

  private isAtEnd(): boolean {
    return this.peek().type === TokenType.EOF;
  }

  private peek(): Token {
    return this.tokens[this.current];
  }

  private previous(): Token {
    return this.tokens[this.current - 1];
  }

  private consume(type: TokenType, message: string): Token {
    if (this.check(type)) {
      return this.advance();
    }
    throw this.error(message);
  }

  /*** Where `token` is in the source, as an AST node's span. ***/
  private spanOf(token: Token): Span {
    const start = { column: token.column, line: token.line, offset: token.offset };
    return { end: { ...start, column: start.column + token.value.length, offset: start.offset + token.value.length }, start };
  }

  private error(message: string): SyntaxError {
    const token = this.peek();
    return new SyntaxError(message, {
      location: {
        line: token.line,
        column: token.column,
        offset: token.offset
      }
    });
  }
}
