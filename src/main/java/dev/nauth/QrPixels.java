package dev.nauth;

import io.nayuki.qrcodegen.DataTooLongException;
import io.nayuki.qrcodegen.QrCode;
import io.nayuki.qrcodegen.QrSegment;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.Collections;

/** Pure CPU work. No Bukkit objects or network calls on the encoder thread. */
final class QrPixels {
    static final int SIDE = 128;
    private static final int MARGIN = 4;
    // Version 9 is 53 modules wide. Version 10 would need (57 + 8) * 2 = 130 pixels.
    private static final int MAX_VERSION = 9;

    static boolean[] encode(String url) {
        byte[] data = url.getBytes(StandardCharsets.UTF_8);
        QrCode code;
        try {
            code = QrCode.encodeSegments(Collections.singletonList(QrSegment.makeBytes(data)),
                    QrCode.Ecc.MEDIUM, 1, MAX_VERSION, -1, true);
        } catch (DataTooLongException tooLong) {
            return null;
        }
        int scale = SIDE / (code.size + 2 * MARGIN);
        int offset = (SIDE - code.size * scale) / 2;
        boolean[] black = new boolean[SIDE * SIDE];
        for (int y = 0; y < code.size; y++) {
            int start = (offset + y * scale) * SIDE + offset;
            for (int x = 0; x < code.size; x++) {
                if (!code.getModule(x, y)) continue;
                int left = start + x * scale;
                Arrays.fill(black, left, left + scale, true);
            }
            for (int dy = 1; dy < scale; dy++)
                System.arraycopy(black, start, black, start + dy * SIDE, code.size * scale);
        }
        return black;
    }
}
