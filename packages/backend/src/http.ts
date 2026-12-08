// Caido 0.60 backends have no global `fetch`; it is exported by the "caido:http" module.
// Kept in its own file so tests can replace it with mock.module("./http").
export { fetch } from "caido:http";
