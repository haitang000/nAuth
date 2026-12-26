package dev.nauth.protocol;

import java.nio.ByteBuffer;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Base64;
import java.util.UUID;

/** Version 1. The nonce belongs to one backend connection and never enters the browser. */
public final class SessionMessage {
    public static final String CHANNEL = "nauth:session";
    public static final int NONCE_BYTES = 32;
    private static final byte VERSION = 1, CHALLENGE = 1, PASS = 2;
    private static final int LENGTH = 2 + 16 + NONCE_BYTES;

    private SessionMessage() {}

    /** A separate server-to-server credential, never used as a browser ticket. */
    public static String passwordKey(byte[] pass) {
        try {
            MessageDigest digest = MessageDigest.getInstance("SHA-256");
            digest.update("nauth:password:v1".getBytes(StandardCharsets.US_ASCII));
            return Base64.getUrlEncoder().withoutPadding().encodeToString(digest.digest(pass));
        } catch (NoSuchAlgorithmException impossible) {
            throw new IllegalStateException(impossible);
        }
    }

    public static byte[] challenge(UUID player, byte[] nonce) {
        if (nonce.length != NONCE_BYTES) throw new IllegalArgumentException("Invalid nonce length");
        return ByteBuffer.allocate(LENGTH).put(VERSION).put(CHALLENGE)
                .putLong(player.getMostSignificantBits()).putLong(player.getLeastSignificantBits())
                .put(nonce).array();
    }

    public static byte[] reply(UUID player, byte[] challenge) {
        if (challenge.length != LENGTH) return null;
        ByteBuffer in = ByteBuffer.wrap(challenge);
        if (in.get() != VERSION || in.get() != CHALLENGE
                || !player.equals(new UUID(in.getLong(), in.getLong()))) return null;
        byte[] pass = challenge.clone();
        pass[1] = PASS;
        return pass;
    }
}
