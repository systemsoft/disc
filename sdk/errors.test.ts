/*** SPDX-License-Identifier: Apache-2.0
     Copyright 2026 Ideas Never Cease ***/

import {
  assertEquals,
  assertInstanceOf,
  assertStringIncludes
} from "@ende/assert";

import {
  CardinalityViolationError,
  ConstraintViolationError,
  createQueryError,
  DeadlockError,
  DiscAuthError,
  DiscClientError,
  DiscConnectionError,
  DiscErrorCode,
  DiscNetworkError,
  DiscProtocolError,
  DiscQueryError,
  DiscServerError,
  DiscTimeoutError,
  DiscTransactionError,
  ForeignKeyViolationError,
  SerializationFailureError,
  UniqueViolationError
} from "./errors.ts";

Ende.test("errors - DiscClientError base", () => {
  const err = new DiscClientError("test", DiscErrorCode.QUERY_ERROR);
  assertEquals(err.name, "DiscClientError");
  assertEquals(err.code, DiscErrorCode.QUERY_ERROR);
  assertEquals(err.message, "test");
  assertInstanceOf(err, Error);
});

Ende.test("errors - DiscQueryError single error", () => {
  const err = new DiscQueryError([{ message: "Syntax error at line 1" }]);
  assertEquals(err.name, "DiscQueryError");
  assertEquals(err.code, DiscErrorCode.QUERY_ERROR);
  assertEquals(err.errors.length, 1);
  assertEquals(err.message, "Syntax error at line 1");
  assertInstanceOf(err, DiscClientError);
});

Ende.test("errors - DiscQueryError multiple errors", () => {
  const err = new DiscQueryError([
    { message: "Error A" },
    { message: "Error B" }
  ]);
  assertStringIncludes(err.message, "2 query errors");
  assertStringIncludes(err.message, "Error A");
  assertEquals(err.errors.length, 2);
});

Ende.test("errors - DiscQueryError preserves locations and path", () => {
  const err = new DiscQueryError([{
    message: "Bad field",
    locations: [{ line: 3, column: 7 }],
    path: ["users", 0],
    extensions: { code: "UNKNOWN_FIELD" }
  }]);
  assertEquals(err.errors[0].locations?.[0].line, 3);
  assertEquals(err.errors[0].path?.[1], 0);
});

Ende.test("errors - DiscNetworkError with cause", () => {
  const cause = new TypeError("fetch failed");
  const err = new DiscNetworkError("Network failure", cause);
  assertEquals(err.name, "DiscNetworkError");
  assertEquals(err.code, DiscErrorCode.NETWORK_ERROR);
  assertEquals(err.cause, cause);
});

Ende.test("errors - DiscNetworkError without cause", () => {
  const err = new DiscNetworkError("Connection reset");
  assertEquals(err.cause, undefined);
});

Ende.test("errors - DiscTimeoutError", () => {
  const err = new DiscTimeoutError(5000);
  assertEquals(err.name, "DiscTimeoutError");
  assertEquals(err.code, DiscErrorCode.TIMEOUT);
  assertEquals(err.timeoutMs, 5000);
  assertStringIncludes(err.message, "5000ms");
});

Ende.test("errors - DiscAuthError default status", () => {
  const err = new DiscAuthError("Invalid token");
  assertEquals(err.name, "DiscAuthError");
  assertEquals(err.code, DiscErrorCode.AUTH_ERROR);
  assertEquals(err.statusCode, 401);
});

Ende.test("errors - DiscAuthError custom status", () => {
  const err = new DiscAuthError("Forbidden", 403);
  assertEquals(err.statusCode, 403);
});

Ende.test("errors - DiscConnectionError", () => {
  const cause = new Error("ECONNREFUSED");
  const err = new DiscConnectionError("Server unreachable", cause);
  assertEquals(err.name, "DiscConnectionError");
  assertEquals(err.code, DiscErrorCode.CONNECTION_ERROR);
  assertEquals(err.cause, cause);
});

Ende.test("errors - DiscTransactionError", () => {
  const err = new DiscTransactionError("Transaction already committed");
  assertEquals(err.name, "DiscTransactionError");
  assertEquals(err.code, DiscErrorCode.TRANSACTION_ERROR);
});

Ende.test("errors - DiscProtocolError", () => {
  const err = new DiscProtocolError("Unexpected response format", 502);
  assertEquals(err.name, "DiscProtocolError");
  assertEquals(err.code, DiscErrorCode.PROTOCOL_ERROR);
  assertEquals(err.statusCode, 502);
});

Ende.test("errors - DiscServerError", () => {
  const err = new DiscServerError("Internal server error", 500);
  assertEquals(err.name, "DiscServerError");
  assertEquals(err.code, DiscErrorCode.SERVER_ERROR);
  assertEquals(err.statusCode, 500);
});

Ende.test("errors - inheritance chain", () => {
  const err = new DiscQueryError([{ message: "test" }]);
  assertInstanceOf(err, DiscQueryError);
  assertInstanceOf(err, DiscClientError);
  assertInstanceOf(err, Error);
});

// --- SQLSTATE-typed query errors (Phase 7, S5) ---

const UNIQUE = {
  extensions: {
    code: "EXECUTION_ERROR",
    constraint: "uk_git_ref_program_id_name",
    detail: "Key (program_id, name)=(p, main) already exists.",
    sqlState: "23505",
    table: "git_ref"
  },
  message: "duplicate key value violates unique constraint \"uk_git_ref_program_id_name\""
};

Ende.test("errors - createQueryError maps 23505 to UniqueViolationError with the constraint fields", () => {
  const err = createQueryError([UNIQUE]);
  assertInstanceOf(err, UniqueViolationError);
  assertInstanceOf(err, ConstraintViolationError);
  assertInstanceOf(err, DiscQueryError);
  assertEquals(err.name, "UniqueViolationError");
  assertEquals(err.code, DiscErrorCode.QUERY_ERROR);
  assertEquals(err.sqlState, "23505");
  assertEquals(err.constraint, "uk_git_ref_program_id_name");
  assertEquals(err.table, "git_ref");
  assertEquals(err.detail, "Key (program_id, name)=(p, main) already exists.");
  assertStringIncludes(err.message, "duplicate key");
  assertEquals(err.errors, [UNIQUE]);
});

Ende.test("errors - createQueryError maps 23503 to ForeignKeyViolationError", () => {
  const err = createQueryError([{ extensions: { constraint: "fk_git_ref_program", sqlState: "23503" }, message: "fk" }]);
  assertInstanceOf(err, ForeignKeyViolationError);
  assertInstanceOf(err, ConstraintViolationError);
  assertEquals(err.name, "ForeignKeyViolationError");
  assertEquals(err.constraint, "fk_git_ref_program");
});

Ende.test("errors - a query error carries Gel's hint", () => {
  const hint = "Units smaller than days cannot be used for std::cal::date_duration.";
  const err = createQueryError([{ extensions: { hint, sqlState: "22007" }, message: "invalid input syntax for type std::cal::date_duration: '1 hour'" }]);
  assertEquals(err.hint, hint);
  assertEquals(createQueryError([{ message: "x" }]).hint, undefined);
});

Ende.test("errors - createQueryError maps any other class-23 state to ConstraintViolationError", () => {
  for (const sqlState of ["23502", "23514", "23000"]) {
    const err = createQueryError([{ extensions: { sqlState }, message: "check" }]);
    assertInstanceOf(err, ConstraintViolationError, sqlState);
    assertEquals(err.name, "ConstraintViolationError", sqlState);
    assertEquals(err.sqlState, sqlState);
    assertEquals(err instanceof UniqueViolationError, false, sqlState);
    assertEquals(err instanceof ForeignKeyViolationError, false, sqlState);
  }
});

Ende.test("errors - createQueryError maps 40001 and 40P01 to their own classes", () => {
  const serialization = createQueryError([{ extensions: { sqlState: "40001" }, message: "could not serialize access" }]);
  assertInstanceOf(serialization, SerializationFailureError);
  assertInstanceOf(serialization, DiscQueryError);
  assertEquals(serialization.name, "SerializationFailureError");
  assertEquals(serialization instanceof ConstraintViolationError, false);

  const deadlock = createQueryError([{ extensions: { sqlState: "40P01" }, message: "deadlock detected" }]);
  assertInstanceOf(deadlock, DeadlockError);
  assertInstanceOf(deadlock, DiscQueryError);
  assertEquals(deadlock.name, "DeadlockError");
});

Ende.test("errors - createQueryError maps 21000 to CardinalityViolationError", () => {
  const err = createQueryError([{ extensions: { sqlState: "21000" }, message: "'default::Program' with id '0' does not exist" }]);
  assertInstanceOf(err, CardinalityViolationError);
  assertInstanceOf(err, DiscQueryError);
  assertEquals(err.name, "CardinalityViolationError");
  assertEquals(err instanceof ConstraintViolationError, false);
});

Ende.test("errors - createQueryError without a SQLSTATE is a plain DiscQueryError", () => {
  for (
    const errors of [[{ message: "Unknown type 'Foo'" }], [{ extensions: { code: "COMPILATION_ERROR" }, message: "x" }], [{
      extensions: { sqlState: "42P01" },
      message: "no table"
    }]]
  ) {
    const err = createQueryError(errors);
    assertEquals(err.constructor, DiscQueryError, JSON.stringify(errors));
    assertEquals(err.name, "DiscQueryError");
  }
  assertEquals(createQueryError([{ message: "plain" }]).sqlState, undefined);
  assertEquals(createQueryError([{ extensions: { sqlState: "42P01" }, message: "no table" }]).sqlState, "42P01");
});

Ende.test("errors - createQueryError reads the SQLSTATE of the first error only", () => {
  const err = createQueryError([{ message: "first" }, UNIQUE]);
  assertEquals(err.constructor, DiscQueryError);
  assertStringIncludes(err.message, "2 query errors");
});

Ende.test("errors - DiscErrorCode enum values", () => {
  assertEquals(DiscErrorCode.QUERY_ERROR, "QUERY_ERROR");
  assertEquals(DiscErrorCode.NETWORK_ERROR, "NETWORK_ERROR");
  assertEquals(DiscErrorCode.TIMEOUT, "TIMEOUT");
  assertEquals(DiscErrorCode.AUTH_ERROR, "AUTH_ERROR");
  assertEquals(DiscErrorCode.CONNECTION_ERROR, "CONNECTION_ERROR");
  assertEquals(DiscErrorCode.TRANSACTION_ERROR, "TRANSACTION_ERROR");
  assertEquals(DiscErrorCode.PROTOCOL_ERROR, "PROTOCOL_ERROR");
  assertEquals(DiscErrorCode.SERVER_ERROR, "SERVER_ERROR");
});
