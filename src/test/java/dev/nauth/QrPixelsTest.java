package dev.nauth;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import org.junit.jupiter.api.Test;

import java.util.Arrays;

import static org.junit.jupiter.api.Assertions.*;

class QrPixelsTest {
    private static final String TICKET = "9hYbt12FZa6myM_l42u41kEz3X4C_wHEscoUWy-pi3s";

    @Test void scanShortAndLongUrls() throws Exception {
        check("https://mc.test/#" + TICKET, 3, 33);
        check("https://login.example.org/#" + TICKET, 2, 37);
        char[] label = new char[60];
        Arrays.fill(label, 'a');
        String longest = "https://" + new String(label) + "." + new String(label) + ".testx/#" + TICKET;
        assertEquals(180, longest.length());
        check(longest, 2, 53);
        assertNull(QrPixels.encode(longest.replace(".testx", ".testxy")));
    }

    private void check(String url, int scale, int modules) throws Exception {
        boolean[] pixels = QrPixels.encode(url);
        assertEquals(128 * 128, pixels.length);
        int offset = (128 - scale * modules) / 2;
        assertTrue(offset >= 4 * scale);
        int[] rgb = new int[pixels.length];
        for (int y = 0; y < 128; y++) for (int x = 0; x < 128; x++) {
            int i = y * 128 + x;
            rgb[i] = pixels[i] ? 0 : 0xffffff;
            if (x < offset || y < offset || x >= offset + modules * scale || y >= offset + modules * scale)
                assertFalse(pixels[i]);
            else
                assertEquals(pixels[i - (x - offset) % scale - 128 * ((y - offset) % scale)], pixels[i]);
        }
        BinaryBitmap image = new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(128, 128, rgb)));
        assertEquals(url, new QRCodeReader().decode(image).getText());
    }
}
