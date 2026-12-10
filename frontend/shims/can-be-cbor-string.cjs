"use strict";
// Drop-in replacement for @harmoniclabs/cbor/dist/CanBeCborString.js.
//
// The original requires ./CborString/index.js at module top level.
// CborString in turn requires ./Cbor, and Cbor requires ./SubCborRef,
// which extends CborString — so entering this circular cluster through
// CanBeCborString (as Rollup's production module ordering does) evaluates
// SubCborRef while CborString is still undefined and throws
// "Class extends value undefined is not a constructor or null".
// (Reproducible in plain Node: require('@harmoniclabs/cbor/dist/CanBeCborString.js')
// crashes, while require('@harmoniclabs/cbor') — which loads Cbor first — works.)
//
// Deferring the CborString require into the function body keeps module
// initialization order-independent: by the time forceCborString is called,
// the bundle has finished initializing and CborString is defined.
Object.defineProperty(exports, "__esModule", { value: true });
exports.forceCborString = void 0;
var bytestring_1 = require("@harmoniclabs/bytestring");
function forceCborString(cStr) {
  var CborString_1 = require("@harmoniclabs/cbor/dist/CborString/index.js");
  return new CborString_1.CborString(
    cStr instanceof bytestring_1.ByteString ? cStr.toBuffer() : cStr,
  );
}
exports.forceCborString = forceCborString;
