package dev.nauth;

import org.bukkit.configuration.file.FileConfiguration;
import org.bukkit.entity.Player;
import org.bukkit.scheduler.BukkitTask;

import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
import java.io.IOException;
import java.util.HashMap;
import java.util.Map;
import java.util.UUID;
import java.util.logging.Level;

/** Outbound-only BungeeCord plugin messages, also supported by Velocity. */
final class ProxyTransfer implements AutoCloseable {
    private static final String CHANNEL = "BungeeCord";
    private static final long RETRY_TICKS = 100L;
    private final NAuth plugin;
    private final String target;
    private final int delay;
    private final byte[] connect;
    private final Map<UUID, BukkitTask> tasks = new HashMap<>();

    ProxyTransfer(NAuth plugin) {
        this.plugin = plugin;
        FileConfiguration config = plugin.getConfig();
        target = config.getString("transfer.target", "").trim();
        delay = config.getInt("transfer.delay-ticks", 10);
        if (target.isEmpty() || target.length() > 128 || target.chars().anyMatch(Character::isISOControl))
            throw new IllegalArgumentException("transfer.target 应为代理配置中的目标服务器名称");
        if (delay < 0 || delay > 200)
            throw new IllegalArgumentException("transfer.delay-ticks 应在 0 到 200 之间");

        ByteArrayOutputStream buffer = new ByteArrayOutputStream();
        try (DataOutputStream out = new DataOutputStream(buffer)) {
            out.writeUTF("Connect");
            out.writeUTF(target);
        } catch (IOException ex) {
            throw new IllegalStateException("无法编码跨服请求", ex);
        }
        connect = buffer.toByteArray();
        plugin.getServer().getMessenger().registerOutgoingPluginChannel(plugin, CHANNEL);
        plugin.getLogger().info("已开启登录后跨服，目标服务器 " + target);
    }

    private boolean authenticated(Player p) {
        return p.isOnline() && !plugin.locked(p) && plugin.getServer().getPlayer(p.getUniqueId()) == p;
    }

    void request(Player player) {
        if (!authenticated(player)) return;
        UUID id = player.getUniqueId();
        if (tasks.containsKey(id)) {
            player.sendMessage("§e[nAuth] 正在等待跨服连接，请稍候。");
            return;
        }
        player.sendMessage("§a[nAuth] 正在连接 " + target + "…");
        tasks.put(id, plugin.getServer().getScheduler().runTaskLater(plugin, () -> {
            tasks.remove(id);
            if (!authenticated(player)) return;
            // Connect has no acknowledgement. A successful server switch normally fires quit.
            tasks.put(id, plugin.getServer().getScheduler().runTaskLater(plugin, () -> {
                tasks.remove(id);
                if (authenticated(player)) {
                    player.sendMessage("§e[nAuth] 如果仍在登录服，可输入 /nauth retry 重试连接 " + target + "。");
                }
            }, RETRY_TICKS));
            try {
                player.sendPluginMessage(plugin, CHANNEL, connect.clone());
            } catch (RuntimeException ex) {
                plugin.getLogger().log(Level.WARNING, "无法发送跨服请求到 " + target, ex);
                player.sendMessage("§c[nAuth] 跨服请求发送失败，请稍后重试。");
            }
        }, delay));
    }

    boolean cancel(UUID id) {
        BukkitTask task = tasks.remove(id);
        if (task == null) return false;
        task.cancel();
        return true;
    }

    @Override public void close() {
        for (BukkitTask task : tasks.values()) task.cancel();
        tasks.clear();
        plugin.getServer().getMessenger().unregisterOutgoingPluginChannel(plugin, CHANNEL);
    }
}
