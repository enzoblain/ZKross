pragma circom 2.2.3;

// Proves knowledge of two factors `a` and `b` of a public product `c`,
// bound to a public `tag`, without revealing the factors.
//
// Public signals, in the order the verifier sees them:
//   0: c    (output: Circom lists outputs before public inputs)
//   1: tag  (public input)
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

    c <== a * b;

    // A public input that appears in no constraint is not bound by the proof:
    // anyone could change it and the proof would still verify. Squaring it
    // into a dummy signal makes it part of the statement.
    signal tagSquare;
    tagSquare <== tag * tag;
}

component main { public [tag] } = Multiplier();
