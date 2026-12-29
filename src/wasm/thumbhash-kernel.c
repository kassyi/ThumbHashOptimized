// SIMD kernel for ../thumbhash-simd.ts. After editing, run `npm run build:kernel` (needs clang and wasm-ld).
#include <wasm_simd128.h>
#define EX(n) __attribute__((export_name(#n)))
typedef v128_t V;

#define PAD 32                       // tail groups may read up to 7 pixels outside a row
#define K 1073709056.0               // cosines are stored as integers scaled by 32767·32768

static double rows[100][16];         // row coefficients, then folded top/bottom
static double out[7][16];            // result: [cy][k]
static double ty[100][8];            // vertical cosines [y][cy], written by JS
static double txa[13][5][4];         // alpha: horizontal cosines per group of 4 pixel pairs, written by JS
static float dco[7][8], dpq[3][8], dal[5][8]; // decoder coefficients [cy][cx]; dpq holds P in lanes 0-3, Q in 4-7
static float dx[4][6][4], dy[32][8]; // decoder cosines
static short tx[101][7][13][8];      // opaque: per width, per group of 8 pixel pairs: mask, then hi/lo for c = 1..6
static unsigned char pix[PAD + 40000 + PAD] __attribute__((aligned(16)));
static unsigned char dout[32 * 32 * 4 + 16];

EX(ptr) void *ptr(int i) {
  switch (i) {
    case 0: return pix + PAD;
    case 1: return tx;
    case 2: return ty;
    case 3: return txa;
    case 4: return out;
    case 5: return dco;
    case 6: return dpq;
    case 7: return dal;
    case 8: return dx;
    case 9: return dy;
    default: return dout;
  }
}

#define LD(p) wasm_v128_load(p)
#define ST(p, v) wasm_v128_store(p, v)

// bit 0: every pixel is opaque, bit 1: R = G = B everywhere, bit 2: R = G everywhere
EX(scan) int scan(int n) {
  const unsigned *p = (const unsigned *)(pix + PAD);
  V a0 = wasm_i32x4_splat(-1), a1 = a0, d0 = wasm_i32x4_splat(0), d1 = d0;
  int i = 0;
  for (; i + 8 <= n; i += 8) {
    V v = LD(p + i), u = LD(p + i + 4);
    a0 = wasm_v128_and(a0, v); a1 = wasm_v128_and(a1, u);
    d0 = wasm_v128_or(d0, wasm_v128_xor(v, wasm_u32x4_shr(v, 8))); d1 = wasm_v128_or(d1, wasm_v128_xor(u, wasm_u32x4_shr(u, 8)));
  }
  unsigned a = -1, d = 0;
  for (; i < n; i++) a &= p[i], d |= p[i] ^ (p[i] >> 8);
  a0 = wasm_v128_and(a0, a1); d0 = wasm_v128_or(d0, d1);
  a0 = wasm_v128_and(a0, wasm_i32x4_shuffle(a0, a0, 2, 3, 0, 1));
  d0 = wasm_v128_or(d0, wasm_i32x4_shuffle(d0, d0, 2, 3, 0, 1));
  a &= wasm_u32x4_extract_lane(a0, 0) & wasm_u32x4_extract_lane(a0, 1);
  d |= wasm_u32x4_extract_lane(d0, 0) | wasm_u32x4_extract_lane(d0, 1);
  return (a >> 24 == 255) | ((d & 0xffff) == 0) << 1 | ((d & 0xff) == 0) << 2;
}

// [Σa, Σb, Σc, Σd] of four int32x4 vectors
static V sum4(V a, V b, V c, V d) {
  V ab = wasm_i32x4_add(wasm_i32x4_shuffle(a, b, 0, 2, 4, 6), wasm_i32x4_shuffle(a, b, 1, 3, 5, 7));
  V cd = wasm_i32x4_add(wasm_i32x4_shuffle(c, d, 0, 2, 4, 6), wasm_i32x4_shuffle(c, d, 1, 3, 5, 7));
  return wasm_i32x4_add(wasm_i32x4_shuffle(ab, cd, 0, 2, 4, 6), wasm_i32x4_shuffle(ab, cd, 1, 3, 5, 7));
}

// Vertical transform: out[cy][k] = Σ rows[y][k] · cos, using the top/bottom symmetry.
// Frequencies cy ≥ 3 only need the first `hv` vectors (opaque images: luma only).
static void columns(int h, int ny, int hv) {
  int hh = h >> 1;
  for (int a = 0, b = h - 1; a < b; a++, b--)
    for (int i = 0; i < 16; i += 2) {
      V p = LD(rows[a] + i), q = LD(rows[b] + i);
      ST(rows[a] + i, wasm_f64x2_add(p, q));
      ST(rows[b] + i, wasm_f64x2_sub(p, q));
    }
  for (int cy = 0; cy < ny; cy++) {
    int odd = cy & 1, n = odd ? hh : h - hh, wide = cy < 3 || hv > 4;
    V z = wasm_f64x2_splat(0), s0 = z, s1 = z, s2 = z, s3 = z, s4 = z, s5 = z, s6 = z, s7 = z;
#define CA(s, i) s = wasm_f64x2_add(s, wasm_f64x2_mul(LD(r + 2 * i), f))
    for (int y = 0; y < n; y++) {
      const double *r = rows[odd ? h - 1 - y : y];
      V f = wasm_f64x2_splat(ty[y][cy]);
      CA(s0, 0); CA(s1, 1); CA(s2, 2); CA(s3, 3);
      if (wide) { CA(s4, 4); CA(s5, 5); CA(s6, 6); CA(s7, 7); }
    }
    double *o = out[cy];
    ST(o, s0); ST(o + 2, s1); ST(o + 4, s2); ST(o + 6, s3); ST(o + 8, s4); ST(o + 10, s5); ST(o + 12, s6); ST(o + 14, s7);
  }
}

#define F2(v) wasm_f64x2_convert_low_i32x4(v)
#define F2H(v) wasm_f64x2_convert_low_i32x4(wasm_i32x4_shuffle(v, v, 2, 3, 2, 3))
#define SH(a, b, ...) wasm_i8x16_shuffle(a, b, __VA_ARGS__)
#define LO(v) wasm_u16x8_extend_low_u8x16(v)
#define HI(v) wasm_u16x8_extend_high_u8x16(v)
#define ADD wasm_i16x8_add
#define SUB wasm_i16x8_sub
#define DOT(acc, x, t) acc = wasm_i32x4_add(acc, wasm_i32x4_dot_i16x8(x, LD(t)))

// Opaque pixels. Everything up to the row sums is integer arithmetic: S, P, Q fit in 16 bits and the
// cosines are 30-bit integers split into two 15-bit halves, so each product pair is one pmaddwd.
EX(opaque) void opaque(int w, int h, int ny) {
  int n = (w + 1) >> 1, G = (n + 7) >> 3;
  for (int y = 0; y < h; y++) {
    const unsigned *p = (const unsigned *)(pix + PAD) + y * w;
    const short *t = tx[w][0][0];
    V z = wasm_i32x4_splat(0), s0 = z, p0 = z, q0 = z;
    V s1h = z, s1l = z, s2h = z, s2l = z, s3h = z, s3l = z, s4h = z, s4l = z, s5h = z, s5l = z, s6h = z, s6l = z;
    V p1h = z, p1l = z, p2h = z, p2l = z, q1h = z, q1l = z, q2h = z, q2l = z;
    for (int g = 0; g < G; g++, t += 13 * 8) {
      V a = LD(p + 8 * g), b = LD(p + 8 * g + 4), c = LD(p + w - 8 - 8 * g), d = LD(p + w - 4 - 8 * g);
      V rgl = SH(a, b, 0, 4, 8, 12, 16, 20, 24, 28, 1, 5, 9, 13, 17, 21, 25, 29), bl = SH(a, b, 2, 6, 10, 14, 18, 22, 26, 30, 0, 0, 0, 0, 0, 0, 0, 0);
      V rgr = SH(c, d, 28, 24, 20, 16, 12, 8, 4, 0, 29, 25, 21, 17, 13, 9, 5, 1), br = SH(c, d, 30, 26, 22, 18, 14, 10, 6, 2, 0, 0, 0, 0, 0, 0, 0, 0);
      V Rl = LO(rgl), Gl = HI(rgl), Bl = LO(bl), Rr = LO(rgr), Gr = HI(rgr), Br = LO(br);
      V tl = ADD(Rl, Gl), tr = ADD(Rr, Gr);
      V Sl = ADD(tl, Bl), Sr = ADD(tr, Br), Pl = SUB(SUB(tl, Bl), Bl), Pr = SUB(SUB(tr, Br), Br), Ql = SUB(Rl, Gl), Qr = SUB(Rr, Gr);
      V eS = ADD(Sl, Sr), oS = SUB(Sl, Sr), eP = ADD(Pl, Pr), oP = SUB(Pl, Pr), eQ = ADD(Ql, Qr), oQ = SUB(Ql, Qr);
      DOT(s0, eS, t); DOT(p0, eP, t); DOT(q0, eQ, t);
      DOT(s1h, oS, t + 8); DOT(s1l, oS, t + 16); DOT(s2h, eS, t + 24); DOT(s2l, eS, t + 32);
      DOT(s3h, oS, t + 40); DOT(s3l, oS, t + 48); DOT(s4h, eS, t + 56); DOT(s4l, eS, t + 64);
      DOT(s5h, oS, t + 72); DOT(s5l, oS, t + 80); DOT(s6h, eS, t + 88); DOT(s6l, eS, t + 96);
      DOT(p1h, oP, t + 8); DOT(p1l, oP, t + 16); DOT(p2h, eP, t + 24); DOT(p2l, eP, t + 32);
      DOT(q1h, oQ, t + 8); DOT(q1l, oQ, t + 16); DOT(q2h, eQ, t + 24); DOT(q2l, eQ, t + 32);
    }
    // Row layout: S0 P0 | S1..S6 | Q0 0 | P1 P2 | Q1 Q2, each value scaled by K (hi·32768 + lo).
    double *o = rows[y];
    const V k15 = wasm_f64x2_splat(32768.0), kdc = wasm_f64x2_splat(K / 2); // the mask counts each pair twice
    V dc = sum4(s0, p0, q0, z), h1 = sum4(s1h, s2h, s3h, s4h), l1 = sum4(s1l, s2l, s3l, s4l);
    V h2 = sum4(s5h, s6h, p1h, p2h), l2 = sum4(s5l, s6l, p1l, p2l), q = sum4(q1h, q2h, q1l, q2l);
#define HL(h, l) wasm_f64x2_add(wasm_f64x2_mul(h, k15), l)
    ST(o, wasm_f64x2_mul(F2(dc), kdc)); ST(o + 8, wasm_f64x2_mul(F2H(dc), kdc));
    ST(o + 2, HL(F2(h1), F2(l1))); ST(o + 4, HL(F2H(h1), F2H(l1)));
    ST(o + 6, HL(F2(h2), F2(l2))); ST(o + 10, HL(F2H(h2), F2H(l2)));
    ST(o + 12, HL(F2(q), F2H(q)));
  }
  columns(h, ny, 4);
}

#define MUL32(v, s, A) wasm_i32x4_mul(wasm_v128_and(wasm_u32x4_shr(v, s), m), A)
#define ACC(acc, x, c) acc = wasm_f64x2_add(acc, wasm_f64x2_add(wasm_f64x2_mul(x##l, k##c##l), wasm_f64x2_mul(x##h, k##c##h)))
#define A4 wasm_i32x4_add
#define S4 wasm_i32x4_sub

// Pixels with transparency: alpha and alpha-weighted colour need up to 20 bits, so this one uses doubles.
EX(alpha) void alpha(int w, int h) {
  const V m = wasm_i32x4_splat(255);
  int n = (w + 1) >> 1, G = (n + 3) >> 2;
  for (int y = 0; y < h; y++) {
    const unsigned *p = (const unsigned *)(pix + PAD) + y * w;
    const double *t = txa[0][0];
    V z = wasm_f64x2_splat(0), s0 = z, s1 = z, s2 = z, s3 = z, s4 = z, a0 = z, a1 = z, a2 = z, a3 = z, a4 = z, p0 = z, p1 = z, p2 = z, q0 = z, q1 = z, q2 = z;
    for (int g = 0; g < G; g++, t += 20) {
      V L = LD(p + 4 * g), R = LD(p + w - 4 - 4 * g);
      R = wasm_i32x4_shuffle(R, R, 3, 2, 1, 0);
      V Al = wasm_u32x4_shr(L, 24), Ar = wasm_u32x4_shr(R, 24);
      V Rl = MUL32(L, 0, Al), Gl = MUL32(L, 8, Al), Bl = MUL32(L, 16, Al), Rr = MUL32(R, 0, Ar), Gr = MUL32(R, 8, Ar), Br = MUL32(R, 16, Ar);
      V Sl = A4(A4(Rl, Gl), Bl), Sr = A4(A4(Rr, Gr), Br);
      V Pl = S4(Sl, A4(A4(Bl, Bl), Bl)), Pr = S4(Sr, A4(A4(Br, Br), Br)), Ql = S4(Rl, Gl), Qr = S4(Rr, Gr);
      V eS = A4(Sl, Sr), oS = S4(Sl, Sr), eA = A4(Al, Ar), oA = S4(Al, Ar), eP = A4(Pl, Pr), oP = S4(Pl, Pr), eQ = A4(Ql, Qr), oQ = S4(Ql, Qr);
      V eSl = F2(eS), eSh = F2H(eS), oSl = F2(oS), oSh = F2H(oS), eAl = F2(eA), eAh = F2H(eA), oAl = F2(oA), oAh = F2H(oA);
      V ePl = F2(eP), ePh = F2H(eP), oPl = F2(oP), oPh = F2H(oP), eQl = F2(eQ), eQh = F2H(eQ), oQl = F2(oQ), oQh = F2H(oQ);
      V k0l = LD(t), k0h = LD(t + 2), k1l = LD(t + 4), k1h = LD(t + 6), k2l = LD(t + 8), k2h = LD(t + 10), k3l = LD(t + 12), k3h = LD(t + 14), k4l = LD(t + 16), k4h = LD(t + 18);
      ACC(s0, eS, 0); ACC(s1, oS, 1); ACC(s2, eS, 2); ACC(s3, oS, 3); ACC(s4, eS, 4);
      ACC(a0, eA, 0); ACC(a1, oA, 1); ACC(a2, eA, 2); ACC(a3, oA, 3); ACC(a4, eA, 4);
      ACC(p0, eP, 0); ACC(p1, oP, 1); ACC(p2, eP, 2); ACC(q0, eQ, 0); ACC(q1, oQ, 1); ACC(q2, eQ, 2);
    }
    double *o = rows[y];
#define H2(v) (wasm_f64x2_extract_lane(v, 0) + wasm_f64x2_extract_lane(v, 1))
    o[0] = H2(s0); o[1] = H2(s1); o[2] = H2(s2); o[3] = H2(s3); o[4] = H2(s4); o[5] = H2(a0); o[6] = H2(a1); o[7] = H2(a2); o[8] = H2(a3); o[9] = H2(a4);
    o[10] = H2(p0); o[11] = H2(p1); o[12] = H2(p2); o[13] = H2(q0); o[14] = H2(q1); o[15] = H2(q2);
  }
  columns(h, 5, 8);
}

#define FM(a, b) wasm_f32x4_mul(a, b)
#define FA(a, b) wasm_f32x4_add(a, b)
#define FS(a, b) wasm_f32x4_sub(a, b)
#define SP(v, i) wasm_i32x4_shuffle(v, v, i, i, i, i)
#define TR(v) wasm_i32x4_trunc_sat_f32x4(v)

static inline V pack(V r, V g, V b, V a) { // four floats per channel → 16 saturated bytes, channel by channel
  return wasm_u8x16_narrow_i16x8(wasm_i16x8_narrow_i32x4(TR(r), TR(g)), wasm_i16x8_narrow_i32x4(TR(b), TR(a)));
}

// Decoder: writes w·h RGBA pixels to dout. Needs w ≥ 8.
EX(decode) void decode(int w, int h) {
  int G = (((w + 1) >> 1) + 3) >> 2;
  for (int y = 0; y < h; y++) {
    // Vertical transform of the coefficients for this row.
    V l0 = wasm_f32x4_splat(0), l1 = l0, p = l0, q = l0, a0 = l0, a1 = l0;
    for (int cy = 0; cy < 7; cy++) {
      V f = wasm_f32x4_splat(dy[y][cy]);
      l0 = FA(l0, FM(LD(dco[cy]), f)); l1 = FA(l1, FM(LD(dco[cy] + 4), f));
      if (cy < 3) p = FA(p, FM(LD(dpq[cy]), f)), q = FA(q, FM(LD(dpq[cy] + 4), f));
      if (cy < 5) a0 = FA(a0, FM(LD(dal[cy]), f)), a1 = FA(a1, FM(LD(dal[cy] + 4), f));
    }
    // LPQ → RGB on the coefficients; lane 3 holds luma frequency 3, which all three share.
    V lp = FA(l0, p), r = FA(lp, q), gg = FS(lp, q), b = FS(FS(l0, p), p);
    V r0 = SP(r, 0), r1 = SP(r, 1), r2 = SP(r, 2), g0 = SP(gg, 0), g1 = SP(gg, 1), g2 = SP(gg, 2), b0 = SP(b, 0), b1 = SP(b, 1), b2 = SP(b, 2);
    V l3 = SP(l0, 3), l4 = SP(l1, 0), l5 = SP(l1, 1), l6 = SP(l1, 2);
    V A0 = SP(a0, 0), A1 = SP(a0, 1), A2 = SP(a0, 2), A3 = SP(a0, 3), A4_ = SP(a1, 0);
    unsigned char *o = dout + y * w * 4;
    for (int g = 0; g < G; g++) {
      const float *t = dx[g][0];
      V x1 = LD(t), x2 = LD(t + 4), x3 = LD(t + 8), x4 = LD(t + 12), x5 = LD(t + 16), x6 = LD(t + 20);
      V E = FA(FM(l4, x4), FM(l6, x6)), O = FA(FM(l3, x3), FM(l5, x5));
      V rE = FA(FA(r0, FM(r2, x2)), E), rO = FA(FM(r1, x1), O);
      V gE = FA(FA(g0, FM(g2, x2)), E), gO = FA(FM(g1, x1), O);
      V bE = FA(FA(b0, FM(b2, x2)), E), bO = FA(FM(b1, x1), O);
      V aE = FA(FA(A0, FM(A2, x2)), FM(A4_, x4)), aO = FA(FM(A1, x1), FM(A3, x3));
      V left = pack(FA(rE, rO), FA(gE, gO), FA(bE, bO), FA(aE, aO)), right = pack(FS(rE, rO), FS(gE, gO), FS(bE, bO), FS(aE, aO));
      ST(o + 16 * g, SH(left, left, 0, 4, 8, 12, 1, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15));
      ST(o + (w - 4 - 4 * g) * 4, SH(right, right, 3, 7, 11, 15, 2, 6, 10, 14, 1, 5, 9, 13, 0, 4, 8, 12));
    }
  }
}
