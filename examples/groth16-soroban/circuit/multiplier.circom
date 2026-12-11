pragma circom 2.2.3;

// Proves knowledge of two 64-bit factors `a` and `b` of a public product `c`,
// bound to a public `tag`, without revealing the factors.
//
// Without the range checks the statement would prove nothing: in the BN254
// scalar field every c has a "factorisation" a = 2, b = c / 2 mod r. With
// a, b < 2^64, c = a * b is an ordinary integer product, so the proof shows
// real knowledge of its factors.
//
// Public signals, in the order the verifier sees them:
//   0: c    (output: Circom lists outputs before public inputs)
//   1: tag  (public input)

// Constrains `in` to `n` bits: a range check without circomlib.
template RangeCheck(n) {
    signal input in;
    signal bits[n];
    var sum = 0;
    for (var i = 0; i < n; i++) {
        bits[i] <-- (in >> i) & 1;
        bits[i] * (bits[i] - 1) === 0;
        sum += bits[i] * (1 << i);
    }
    sum === in;
}

template Multiplier() {
    signal input a;
    signal input b;
    signal input tag;
    signal output c;

    // a = 1 or b = 1 would make the statement trivial (c = c * 1).
    signal aInv;
    signal bInv;
    aInv <-- 1 / (a - 1);
    bInv <-- 1 / (b - 1);
    aInv * (a - 1) === 1;
    bInv * (b - 1) === 1;

    RangeCheck(64)(a);
    RangeCheck(64)(b);
    c <== a * b;

    // A public input that appears in no constraint is not bound by the proof:
    // anyone could change it and the proof would still verify. Squaring it
    // into a dummy signal makes it part of the statement.
    signal tagSquare;
    tagSquare <== tag * tag;
}

component main { public [tag] } = Multiplier();
