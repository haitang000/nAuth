package dev.nauth;

import org.bukkit.configuration.file.FileConfiguration;
import org.bukkit.plugin.java.JavaPlugin;

import java.io.*;
import java.nio.charset.StandardCharsets;
import java.nio.file.*;
import java.util.concurrent.*;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/** Private pipes are the only authority for opening and approving game sessions. */
final class WebProcess implements AutoCloseable {
    private final BlockingQueue<String> outgoing = new ArrayBlockingQueue<>(4096);
    private final BlockingQueue<String> replies = new ArrayBlockingQueue<>(4096);
    private final Process child;
    private final Thread writer;
    private volatile boolean closed;

    WebProcess(JavaPlugin plugin, String origin) throws IOException {
        FileConfiguration config = plugin.getConfig();
        if (config.contains("allow-registration") && !config.isBoolean("allow-registration"))
            throw new IllegalArgumentException("allow-registration 应为布尔值 true 或 false");
        Path data = plugin.getDataFolder().toPath().toAbsolutePath();
        Path root = data.resolve("runtime");
        try (ZipInputStream zip = new ZipInputStream(plugin.getResource("runtime.zip"))) {
            ZipEntry entry;
            while ((entry = zip.getNextEntry()) != null) {
                Path file = root.resolve(entry.getName()).normalize();
                if (!file.startsWith(root)) throw new IOException("非法运行文件路径");
                if (entry.isDirectory()) continue;
                Files.createDirectories(file.getParent());
                Files.copy(zip, file, StandardCopyOption.REPLACE_EXISTING);
            }
        }
        ProcessBuilder pb = new ProcessBuilder(config.getString("node", "node"),
                "runtime/server.mjs", origin, config.getString("bind-host", "127.0.0.1"),
                Integer.toString(config.getInt("port")), Integer.toString(config.getInt("remember-days")),
                String.join(",", config.getStringList("trusted-proxies")),
                config.getString("private-puzzles", ""), Boolean.toString(config.getBoolean("match-player-ip", true)),
                config.getString("captcha-mode", "click"), Boolean.toString(config.getBoolean("allow-registration", true)));
        pb.directory(data.toFile());
        child = pb.start();
        // Keep diagnostics off the login protocol pipe and include RayIDs in the server's own log.
        java.util.logging.Logger logger = plugin.getLogger();
        startThread("nAuth-diagnostics", () -> {
            try (BufferedReader in = new BufferedReader(new InputStreamReader(child.getErrorStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = in.readLine()) != null) {
                    if (line.startsWith("[nAuth] RayID=")) logger.warning(line.substring("[nAuth] ".length()));
                    else System.err.println(line);
                }
            } catch (IOException ignored) {
                if (!closed) logger.warning("验证进程的诊断日志流已关闭。");
            }
        });
        writer = startThread("nAuth-write", () -> {
            try (BufferedWriter out = new BufferedWriter(new OutputStreamWriter(child.getOutputStream(), StandardCharsets.UTF_8))) {
                while (!closed) {
                    out.write(outgoing.take());
                    out.newLine();
                    out.flush();
                }
            } catch (IOException | InterruptedException ignored) {
                if (!closed) child.destroy();
            }
        });
        startThread("nAuth-read", () -> {
            try (BufferedReader in = new BufferedReader(new InputStreamReader(child.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = in.readLine()) != null && replies.offer(line)) { /* drained on server thread */ }
            } catch (IOException ignored) {
                // The server tick checks liveness before accepting any new login.
            } finally {
                if (!closed) child.destroy();
            }
        });
    }

    private static Thread startThread(String name, Runnable task) {
        Thread thread = new Thread(task, name);
        thread.setDaemon(true);
        thread.start();
        return thread;
    }

    void send(String line) {
        if (!outgoing.offer(line)) child.destroy();
    }

    String poll() { return replies.poll(); }
    boolean alive() { return child.isAlive(); }

    @Override public void close() {
        closed = true;
        writer.interrupt();
        child.destroy();
        try {
            if (!child.waitFor(2, TimeUnit.SECONDS)) child.destroyForcibly();
        } catch (InterruptedException ex) {
            child.destroyForcibly();
            Thread.currentThread().interrupt();
        }
    }
}
