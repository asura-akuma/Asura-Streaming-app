package app.asurastreaming.mobile;

import java.io.ByteArrayOutputStream;
import java.util.ArrayList;
import java.util.List;

/**
 * Minimal FLV packer for live streaming: H.264 video + AAC audio, one tag per call.
 * Android's MediaCodec gives H.264 in Annex-B form (start codes); FLV wants each NAL unit
 * prefixed by its length, plus one AVCDecoderConfigurationRecord built from SPS and PPS.
 * Plain Java (no Android classes) so it can be tested on a PC.
 */
public final class FlvMuxer {
    private FlvMuxer() {}

    /** FLV file header (audio + video) followed by PreviousTagSize0. */
    public static byte[] header() {
        return new byte[] { 'F', 'L', 'V', 1, 0x05, 0, 0, 0, 9, 0, 0, 0, 0 };
    }

    /** Video sequence header from the encoder's csd-0 (SPS) and csd-1 (PPS), with or without start codes. */
    public static byte[] videoConfigTag(byte[] csd0, byte[] csd1) {
        byte[] sps = null, pps = null;
        List<byte[]> nals = new ArrayList<>(splitNals(csd0));
        if (csd1 != null) nals.addAll(splitNals(csd1));
        for (byte[] n : nals) {
            if (n.length == 0) continue;
            int type = n[0] & 0x1f;
            if (type == 7 && sps == null) sps = n;
            else if (type == 8 && pps == null) pps = n;
        }
        if (sps == null || pps == null || sps.length < 4) throw new IllegalArgumentException("missing SPS/PPS");
        ByteArrayOutputStream rec = new ByteArrayOutputStream();
        rec.write(1);           // configurationVersion
        rec.write(sps[1]);      // AVCProfileIndication
        rec.write(sps[2]);      // profile_compatibility
        rec.write(sps[3]);      // AVCLevelIndication
        rec.write(0xff);        // 4-byte NAL lengths
        rec.write(0xe1);        // 1 SPS
        rec.write((sps.length >> 8) & 0xff);
        rec.write(sps.length & 0xff);
        rec.write(sps, 0, sps.length);
        rec.write(1);           // 1 PPS
        rec.write((pps.length >> 8) & 0xff);
        rec.write(pps.length & 0xff);
        rec.write(pps, 0, pps.length);
        byte[] r = rec.toByteArray();
        byte[] body = new byte[5 + r.length];
        body[0] = 0x17;         // keyframe, AVC
        body[1] = 0;            // AVC sequence header
        System.arraycopy(r, 0, body, 5, r.length);
        return tag(9, 0, body);
    }

    /** Audio sequence header from the AAC encoder's csd-0 (AudioSpecificConfig). */
    public static byte[] audioConfigTag(byte[] asc) {
        byte[] body = new byte[2 + asc.length];
        body[0] = (byte) 0xAF;  // AAC, 44 kHz flag, 16-bit, stereo (FLV ignores these for AAC)
        body[1] = 0;            // AAC sequence header
        System.arraycopy(asc, 0, body, 2, asc.length);
        return tag(8, 0, body);
    }

    /** One encoded video frame (Annex-B or a single raw NAL). Returns null if it has no picture data. */
    public static byte[] videoTag(byte[] frame, int offset, int length, int timestampMs, boolean key) {
        byte[] data = new byte[length];
        System.arraycopy(frame, offset, data, 0, length);
        ByteArrayOutputStream nalu = new ByteArrayOutputStream(length + 32);
        for (byte[] n : splitNals(data)) {
            if (n.length == 0) continue;
            int type = n[0] & 0x1f;
            if (type == 9) continue; // access unit delimiter: not used in FLV
            nalu.write((n.length >>> 24) & 0xff);
            nalu.write((n.length >>> 16) & 0xff);
            nalu.write((n.length >>> 8) & 0xff);
            nalu.write(n.length & 0xff);
            nalu.write(n, 0, n.length);
        }
        if (nalu.size() == 0) return null;
        byte[] payload = nalu.toByteArray();
        byte[] body = new byte[5 + payload.length];
        body[0] = (byte) (key ? 0x17 : 0x27);
        body[1] = 1;            // AVC NALU
        // composition time 0: the encoders we use produce no B-frames
        System.arraycopy(payload, 0, body, 5, payload.length);
        return tag(9, timestampMs, body);
    }

    /** One raw AAC frame (no ADTS header). */
    public static byte[] audioTag(byte[] frame, int offset, int length, int timestampMs) {
        byte[] body = new byte[2 + length];
        body[0] = (byte) 0xAF;
        body[1] = 1;            // AAC raw
        System.arraycopy(frame, offset, body, 2, length);
        return tag(8, timestampMs, body);
    }

    static byte[] tag(int type, int ts, byte[] body) {
        int size = body.length;
        byte[] t = new byte[11 + size + 4];
        t[0] = (byte) type;
        t[1] = (byte) (size >>> 16);
        t[2] = (byte) (size >>> 8);
        t[3] = (byte) size;
        t[4] = (byte) (ts >>> 16);
        t[5] = (byte) (ts >>> 8);
        t[6] = (byte) ts;
        t[7] = (byte) (ts >>> 24); // extended timestamp
        // stream id 0 (bytes 8..10)
        System.arraycopy(body, 0, t, 11, size);
        int prev = 11 + size;
        int o = 11 + size;
        t[o] = (byte) (prev >>> 24);
        t[o + 1] = (byte) (prev >>> 16);
        t[o + 2] = (byte) (prev >>> 8);
        t[o + 3] = (byte) prev;
        return t;
    }

    /** Splits Annex-B data on 00 00 01 / 00 00 00 01 start codes; data without start codes is one NAL. */
    public static List<byte[]> splitNals(byte[] d) {
        List<byte[]> out = new ArrayList<>();
        if (d == null || d.length == 0) return out;
        int n = d.length;
        int start = -1;
        int i = 0;
        boolean annexB = n >= 3 && d[0] == 0 && d[1] == 0 && (d[2] == 1 || (n >= 4 && d[2] == 0 && d[3] == 1));
        if (!annexB) { out.add(d); return out; }
        while (i + 2 < n) {
            if (d[i] == 0 && d[i + 1] == 0 && d[i + 2] == 1) {
                if (start >= 0) {
                    int end = i;
                    while (end > start && d[end - 1] == 0) end--; // trailing zero of a 4-byte start code
                    out.add(slice(d, start, end));
                }
                i += 3;
                start = i;
            } else {
                i++;
            }
        }
        if (start >= 0 && start < n) out.add(slice(d, start, n));
        return out;
    }

    private static byte[] slice(byte[] d, int from, int to) {
        byte[] r = new byte[Math.max(0, to - from)];
        System.arraycopy(d, from, r, 0, r.length);
        return r;
    }
}
