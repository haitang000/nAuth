package dev.nauth;

import dev.nauth.protocol.SessionMessage;
import net.md_5.bungee.api.chat.ClickEvent;
import net.md_5.bungee.api.chat.TextComponent;
import org.bukkit.Location;
import org.bukkit.command.*;
import org.bukkit.entity.Player;
import org.bukkit.event.*;
import org.bukkit.event.player.*;
import org.bukkit.inventory.ItemStack;
import org.bukkit.plugin.java.JavaPlugin;

import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.*;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Future;
import java.util.logging.Level;

public class NAuth extends JavaPlugin implements Listener {
    private final SecureRandom random = new SecureRandom();
    private final Map<UUID, Player> verified = new ConcurrentHashMap<>();
    private final Set<Player> proxyNotified = Collections.newSetFromMap(new IdentityHashMap<Player, Boolean>());
    private final Map<UUID, Session> pending = new HashMap<>();
    private final Map<UUID, PasswordChange> changes = new HashMap<>();
    private final Map<String, AdminRequest> resets = new HashMap<>();
    private final Map<String, AdminRequest> rayQueries = new HashMap<>();
    private WebProcess web;
    private WaitingArea area;
    private LoginMaps maps;
    private ProxyTransfer transfer;
    private int maintenance;
    private String origin;
    private int timeout;
    private boolean ready;

    private static final class AdminRequest {
        final CommandSender sender;
        final String target;
        final long deadline = System.currentTimeMillis() + 10000;
        AdminRequest(CommandSender sender, String target) {
            this.sender = sender;
            this.target = target;
        }
    }

    private static final class PasswordChange {
        final Player player;
        final String token;
        final long issued = System.currentTimeMillis();
        final long expires;
        long approvedUntil;

        PasswordChange(Player player, String token, int timeout) {
            this.player = player;
            this.token = token;
            this.expires = issued + timeout * 1000L;
        }
    }

    private static final class Session {
        final Player player;
        final String token;
        final long expires;
        final WaitingArea.Stay stay;
        long approvedUntil;
        byte[] proxyReply;
        Future<boolean[]> qr;
        Session(Player player, String token, int timeout, WaitingArea.Stay stay) {
            this.player = player;
            this.stay = stay;
            this.token = token;
            this.expires = System.currentTimeMillis() + timeout * 1000L;
        }
    }

    @Override public void onEnable() {
        area = new WaitingArea(this);
        getServer().getPluginManager().registerEvents(this, this);
        getServer().getPluginManager().registerEvents(new Guard(this), this);
        getServer().getScheduler().runTaskTimer(this, this::tick, 1L, 2L);
        try {
            saveDefaultConfig();
            maps = new LoginMaps(this);
            getServer().getMessenger().registerOutgoingPluginChannel(this, SessionMessage.CHANNEL);
            getServer().getMessenger().registerIncomingPluginChannel(this, SessionMessage.CHANNEL,
                    (channel, player, data) -> onChallenge(player, data));
            if (getConfig().getBoolean("transfer.enabled", false)) {
                try {
                    transfer = new ProxyTransfer(this);
                } catch (RuntimeException ex) {
                    getLogger().log(Level.SEVERE, "跨服跳转未启用，本服登录仍可用。请检查 transfer 配置。", ex);
                }
            }
            timeout = getConfig().getInt("timeout-seconds");
            if (timeout < 30 || timeout > 900) throw new IllegalArgumentException("timeout-seconds 应在 30 到 900 之间");
            origin = getConfig().getString("public-url", "").trim().replaceAll("/+$", "");
            if (maps.enabled() && origin.startsWith("http://"))
                getLogger().warning("当前为本机调试地址。手机扫码需要配置手机可访问的 HTTPS public-url。");
            web = new WebProcess(this, origin);
            getLogger().info("正在启动本地验证服务…");
        } catch (Exception e) {
            getLogger().log(Level.SEVERE, "验证服务无法启动，暂停新玩家登录。请检查 Node.js 和配置并重启。", e);
        }
        for (Player player : new ArrayList<>(getServer().getOnlinePlayers())) player.kickPlayer("验证服务正在重启，请重新连接");
    }

    @Override public void onDisable() {
        ready = false;
        if (transfer != null) {
            transfer.close();
            transfer = null;
        }
        for (Session s : new ArrayList<>(pending.values())) reject(s, "验证服务已关闭");
        if (maps != null) maps.close();
        if (web != null) web.close();
        pending.clear();
        changes.clear();
        resets.clear();
        rayQueries.clear();
        verified.clear();
        proxyNotified.clear();
    }

    boolean locked(Player player) { return verified.get(player.getUniqueId()) != player; }

    boolean loginMap(ItemStack item) { return maps != null && maps.marked(item); }

    private void onChallenge(Player player, byte[] data) {
        UUID id = player.getUniqueId();
        if (!player.isOnline() || getServer().getPlayer(id) != player) return;
        byte[] reply = SessionMessage.reply(id, data);
        if (reply == null) return;
        Session s = pending.get(id);
        if (s != null && s.player == player && s.proxyReply == null) s.proxyReply = reply;
        else if (!locked(player)) notifyProxy(player, reply);
    }

    private void notifyProxy(Player player, byte[] reply) {
        if (reply == null || !ready || !proxyNotified.add(player)) return;
        try {
            if (player.getAddress() != null)
                openWeb("GRANT", SessionMessage.passwordKey(reply), player, timeout * 1000L);
            player.sendPluginMessage(this, SessionMessage.CHANNEL, reply);
        } catch (RuntimeException ex) {
            proxyNotified.remove(player);
            getLogger().log(Level.WARNING, "无法通知 Velocity 放行玩家", ex);
            player.sendMessage("§c[nAuth] 无法通知代理，请重新连接。");
        }
    }

    boolean allowsTeleport(PlayerTeleportEvent e) { return area.allows(e); }

    Location anchor(Player player) {
        Session s = pending.get(player.getUniqueId());
        return s != null && s.player == player ? s.stay.anchor : null;
    }

    @EventHandler(priority = EventPriority.HIGHEST)
    public void login(PlayerLoginEvent e) {
        if (!ready || !web.alive()) e.disallow(PlayerLoginEvent.Result.KICK_OTHER, "验证服务尚未就绪，请稍后重试");
    }

    private String nonce() {
        byte[] bytes = new byte[32];
        random.nextBytes(bytes);
        return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes);
    }

    private void openWeb(String op, String token, Player player, long time) {
        String name = Base64.getUrlEncoder().withoutPadding().encodeToString(player.getName().getBytes(StandardCharsets.UTF_8));
        web.send(op + " " + token + " " + player.getUniqueId() + " " + name + " " + time + " "
                + player.getAddress().getAddress().getHostAddress());
    }

    @EventHandler(priority = EventPriority.LOWEST)
    public void join(PlayerJoinEvent e) {
        Player p = e.getPlayer();
        if (!ready || !web.alive() || p.getAddress() == null) {
            p.kickPlayer("验证服务暂不可用");
            return;
        }
        UUID uuid = p.getUniqueId();
        if (transfer != null) transfer.cancel(uuid);
        verified.remove(uuid);
        closeChange(changes.get(uuid));
        Session old = pending.get(uuid);
        if (old != null) reject(old, "连接已更新");
        Session s;
        try {
            maps.clearLeftovers(p);
            Location point = area.point();
            if (point == null) {
                getLogger().severe("验证点不安全或世界未加载，请检查 waiting-point，确保完整方块上有两格空气。");
                p.kickPlayer("验证点不可用，请联系服主");
                return;
            }
            if (maps.enabled()) point.setPitch(45);
            s = new Session(p, nonce(), timeout, area.new Stay(p, point));
            pending.put(uuid, s);
            p.closeInventory();
            // Keep overlapping players out of each other's client-side collision simulation.
            for (Session other : new ArrayList<>(pending.values())) {
                if (other == s) continue;
                p.hidePlayer(this, other.player);
                other.player.hidePlayer(this, p);
            }
            if (!s.stay.enter()) {
                reject(s, "无法进入验证点，请联系服主");
                return;
            }
        } catch (RuntimeException ex) {
            getLogger().log(Level.SEVERE, "准备验证点失败", ex);
            Session failed = pending.get(uuid);
            if (failed != null) reject(failed, "无法进入验证点，请联系服主");
            else p.kickPlayer("无法进入验证点，请联系服主");
            return;
        }
        if (pending.get(uuid) != s) return;
        openWeb("OPEN", s.token, p, s.expires);
        p.sendMessage("§a[nAuth] §f请在 " + timeout + " 秒内完成网页验证。请勿转发链接。");
        s.qr = maps.prepare(loginUrl(s));
        prompt(s);
    }

    private String loginUrl(Session s) { return origin + "/#" + s.token; }

    private void prompt(Session s) {
        link(s.player, loginUrl(s), "【点击打开登录网页】");
        s.player.sendMessage("§7输入 /nauth 可重新显示链接");
    }

    private void link(Player player, String url, String label) {
        try {
            ChatLink.show(player, url, label);
        } catch (LinkageError | UnsupportedOperationException unsupported) {
            player.sendMessage(url);
        }
    }

    private void closeChange(PasswordChange change) {
        if (change != null && changes.remove(change.player.getUniqueId(), change) && web != null)
            web.send("CLOSE " + change.token);
    }

    private void changePassword(Player player) {
        if (!ready || !web.alive() || player.getAddress() == null) {
            player.sendMessage("§c[nAuth] 验证服务暂不可用。");
            return;
        }
        UUID uuid = player.getUniqueId();
        PasswordChange old = changes.get(uuid);
        if (old != null && System.currentTimeMillis() - old.issued < 3000) {
            player.sendMessage("§e[nAuth] 请稍后再获取新链接。");
            return;
        }
        closeChange(old);
        if (transfer != null && transfer.cancel(uuid))
            player.sendMessage("§e[nAuth] 已暂停自动跨服，改密后请使用 /nauth retry 前往目标服。");
        PasswordChange change = new PasswordChange(player, nonce(), timeout);
        changes.put(uuid, change);
        openWeb("CHANGE", change.token, player, change.expires);
        player.sendMessage("§a[nAuth] 请在 " + timeout + " 秒内打开网页修改密码。请勿分享链接或在聊天栏输入密码。");
        link(player, origin + "/#" + change.token, "【点击修改密码】");
    }

    private boolean canAdmin(CommandSender sender, String permission) {
        if (sender instanceof ConsoleCommandSender) return true;
        if (!(sender instanceof Player)) return false;
        Player admin = (Player) sender;
        return admin.isOnline() && !locked(admin) && getServer().getPlayer(admin.getUniqueId()) == admin
                && admin.hasPermission(permission);
    }

    private boolean canReset(CommandSender sender) {
        return canAdmin(sender, "nauth.resetpassword");
    }

    private void queryRay(CommandSender sender, String[] args) {
        if (!canAdmin(sender, "nauth.rayid")) {
            sender.sendMessage("§c[nAuth] 需要登录并拥有 nauth.rayid 权限。");
            return;
        }
        if (args.length != 2 || !args[1].matches("[0-9a-fA-F]{16}")) {
            sender.sendMessage("§e用法 /nauth rayid <RayID>，请输入 16 位十六进制编号。");
            return;
        }
        if (!ready || !web.alive()) {
            sender.sendMessage("§c[nAuth] 验证服务暂不可用。");
            return;
        }
        if (rayQueries.size() >= 64) {
            sender.sendMessage("§e[nAuth] 查询繁忙，请稍后重试。");
            return;
        }
        String id = nonce();
        String rayId = args[1].toLowerCase(Locale.ROOT);
        rayQueries.put(id, new AdminRequest(sender, rayId));
        web.send("RAY " + id + " " + rayId);
    }

    private void rayResult(String[] msg) {
        AdminRequest request = rayQueries.remove(msg[1]);
        if (request == null || !canAdmin(request.sender, "nauth.rayid")) return;
        CommandSender sender = request.sender;
        if (request.deadline <= System.currentTimeMillis()) {
            sender.sendMessage("§c[nAuth] RayID 查询超时，请重试。");
        } else if (msg[0].equals("RAY_ERROR")) {
            sender.sendMessage(msg[2].equals("NOT_FOUND")
                    ? "§e[nAuth] 未找到 RayID " + request.target + "，请核对编号、登录服和记录保留期限。"
                    : "§c[nAuth] 无法查询 RayID，请检查数据库。");
        } else {
            String time = String.format(Locale.ROOT, "%1$tF %1$tT %1$tZ", Long.parseLong(msg[2]));
            String reason = new String(Base64.getUrlDecoder().decode(msg[5]), StandardCharsets.UTF_8);
            sender.sendMessage("§a[nAuth] RayID " + request.target + " §7" + time);
            sender.sendMessage("§7" + msg[3] + " · HTTP " + msg[4]);
            sender.sendMessage("§e原因 §f" + reason);
        }
    }

    private void resetPassword(CommandSender sender, String[] args) {
        if (!canReset(sender)) {
            sender.sendMessage("§c[nAuth] 需要登录并拥有 nauth.resetpassword 权限。");
            return;
        }
        if (args.length != 2 || args[1].isEmpty() || args[1].getBytes(StandardCharsets.UTF_8).length > 128) {
            sender.sendMessage("§e用法 /nauth resetpassword <玩家名或 UUID>，请勿附带密码。");
            return;
        }
        if (sender instanceof Player && (sender.getName().equalsIgnoreCase(args[1])
                || ((Player) sender).getUniqueId().toString().equalsIgnoreCase(args[1]))) {
            sender.sendMessage("§e请使用 /nauth changepassword 修改自己的密码。忘记密码时请由控制台重置。");
            return;
        }
        if (!ready || !web.alive()) {
            sender.sendMessage("§c[nAuth] 验证服务暂不可用。");
            return;
        }
        String id = nonce();
        resets.put(id, new AdminRequest(sender, args[1]));
        String target = Base64.getUrlEncoder().withoutPadding().encodeToString(args[1].getBytes(StandardCharsets.UTF_8));
        web.send("RESET " + id + " " + target);
    }

    private void resetResult(String[] msg) {
        AdminRequest request = resets.remove(msg[1]);
        if (msg[0].equals("RESET_ERROR")) {
            if (request != null && canReset(request.sender)) request.sender.sendMessage(msg[2].equals("NOT_FOUND")
                    ? "§c[nAuth] 未找到该玩家的账号，请核对注册名或 UUID。" : "§c[nAuth] 重置失败，请检查数据库。");
            return;
        }
        // Even a late success must invalidate the old connection.
        UUID uuid = UUID.fromString(msg[2]);
        String playerName = new String(Base64.getUrlDecoder().decode(msg[3]), StandardCharsets.UTF_8);
        closeChange(changes.get(uuid));
        if (transfer != null) transfer.cancel(uuid);
        Player player = verified.remove(uuid);
        Session session = pending.get(uuid);
        String reason = "管理员已重置密码，请取得重置码后重新连接。";
        if (session != null) reject(session, reason);
        if (player != null && player.isOnline()) player.kickPlayer(reason);
        if (request == null) {
            getLogger().warning("玩家 " + playerName + " 的密码重置在超时后完成，请重新签发重置码。");
            return;
        }
        CommandSender sender = request.sender;
        getLogger().info(sender.getName() + " 已重置玩家 " + playerName + " 的密码 (" + uuid + ")");
        if (!canReset(sender)) return;
        sender.sendMessage("§a[nAuth] 已重置 " + playerName + " 的密码。请核实身份后私下转交重置码，15 分钟内有效。");
        String code = msg[4];
        if (sender instanceof Player) {
            try {
                ChatLink.copyCode((Player) sender, code);
                return;
            } catch (IllegalArgumentException | LinkageError | UnsupportedOperationException ignored) {
                // COPY_TO_CLIPBOARD is not available on older Spigot releases.
            }
        }
        sender.sendMessage(code);
    }

    // Load the Spigot chat classes only when available on the server.
    private static final class ChatLink {
        static void copyCode(Player player, String code) {
            TextComponent link = new TextComponent(code + "  [点击复制]");
            link.setColor(net.md_5.bungee.api.ChatColor.AQUA);
            link.setClickEvent(new ClickEvent(ClickEvent.Action.valueOf("COPY_TO_CLIPBOARD"), code));
            player.spigot().sendMessage(link);
        }

        static void show(Player player, String url, String label) {
            TextComponent link = new TextComponent(label);
            link.setBold(true);
            link.setColor(net.md_5.bungee.api.ChatColor.AQUA);
            link.setUnderlined(true);
            link.setClickEvent(new ClickEvent(ClickEvent.Action.OPEN_URL, url));
            player.spigot().sendMessage(link);
        }
    }

    @EventHandler(priority = EventPriority.LOWEST) public void quit(PlayerQuitEvent e) {
        Player p = e.getPlayer();
        rayQueries.values().removeIf(request -> request.sender == p);
        proxyNotified.remove(p);
        UUID uuid = p.getUniqueId();
        if (verified.get(uuid) == p) {
            closeChange(changes.get(uuid));
            verified.remove(uuid);
            if (transfer != null) transfer.cancel(uuid);
        }
        Session s = pending.get(uuid);
        if (s != null && s.player == p) finish(s, false);
    }

    private boolean finish(Session s, boolean success) {
        if (!pending.remove(s.player.getUniqueId(), s)) return false;
        if (s.qr != null) s.qr.cancel(false);
        try {
            maps.remove(s.player);
        } catch (RuntimeException ex) {
            getLogger().log(Level.WARNING, "清理验证地图失败", ex);
        }
        boolean restored = false;
        try {
            restored = s.stay.leave();
        } catch (RuntimeException ex) {
            getLogger().log(Level.SEVERE, "恢复验证前状态失败", ex);
        }
        for (Session other : new ArrayList<>(pending.values())) {
            other.player.showPlayer(this, s.player);
            if (s.player.isOnline()) s.player.showPlayer(this, other.player);
        }
        if (success && restored && s.player.isOnline() && getServer().getPlayer(s.player.getUniqueId()) == s.player) return true;
        if (web != null) web.send("CLOSE " + s.token);
        return false;
    }

    private void reject(Session s, String reason) {
        finish(s, false);
        s.player.kickPlayer(reason);
    }

    private void tick() {
        if (web == null) return;
        if (!web.alive()) {
            ready = false;
            web.close();
            web = null;
            changes.clear();
            for (AdminRequest request : resets.values())
                if (canReset(request.sender)) request.sender.sendMessage("§c[nAuth] 重置结果未知，请在服务恢复后重新签发。");
            resets.clear();
            for (AdminRequest request : rayQueries.values())
                if (canAdmin(request.sender, "nauth.rayid")) request.sender.sendMessage("§c[nAuth] 验证服务暂不可用。");
            rayQueries.clear();
            getLogger().severe("验证进程退出，暂停新玩家登录。请检查日志和配置并重启。");
            for (Session s : new ArrayList<>(pending.values())) reject(s, "验证服务暂不可用");
            pending.clear();
            return;
        }
        String line;
        while ((line = web.poll()) != null) {
            if (line.equals("READY")) {
                ready = true;
                getLogger().info("验证网页已就绪 " + origin);
                continue;
            }
            String[] msg = line.split(" ");
            if ((msg.length == 6 && msg[0].equals("RAY_OK")) || (msg.length == 3 && msg[0].equals("RAY_ERROR"))) {
                rayResult(msg);
                continue;
            }
            if ((msg.length == 5 && msg[0].equals("RESET_OK")) || (msg.length == 3 && msg[0].equals("RESET_ERROR"))) {
                resetResult(msg);
                continue;
            }
            if (msg.length != 3) continue;
            UUID uuid = UUID.fromString(msg[1]);
            if (msg[0].equals("CHECK_CHANGE") || msg[0].equals("CHANGED")) {
                PasswordChange change = changes.get(uuid);
                if (change == null || !change.token.equals(msg[2]) || change.expires <= System.currentTimeMillis()
                        || !change.player.isOnline() || locked(change.player) || getServer().getPlayer(uuid) != change.player) continue;
                if (msg[0].equals("CHECK_CHANGE")) {
                    change.approvedUntil = System.currentTimeMillis() + 5000;
                    web.send("ALLOW_CHANGE " + change.token);
                } else if (change.approvedUntil > System.currentTimeMillis()) {
                    changes.remove(uuid);
                    change.player.sendMessage("§a[nAuth] 密码已修改，所有浏览器的免密登录已撤销。");
                }
                continue;
            }
            if (msg[0].equals("FORGOT")) {
                Player p = verified.get(uuid);
                if (p != null) p.sendMessage("§a[nAuth] 已撤销所有浏览器的免密登录。");
                continue;
            }
            Session s = pending.get(uuid);
            if (s == null || !s.token.equals(msg[2]) || !s.player.isOnline()
                    || s.expires <= System.currentTimeMillis() || getServer().getPlayer(uuid) != s.player) continue;
            if (msg[0].equals("CHECK")) {
                s.approvedUntil = System.currentTimeMillis() + 5000;
                web.send("COMMIT " + s.token);
            }
            if (msg[0].equals("PASS") && s.approvedUntil > System.currentTimeMillis()) {
                if (!finish(s, true)) {
                    s.player.kickPlayer("无法返回原位置，请联系服主检查原世界和传送限制");
                    continue;
                }
                verified.put(uuid, s.player);
                notifyProxy(s.player, s.proxyReply);
                web.send("ACK " + s.token);
                try {
                    s.player.updateCommands();
                } catch (UnsupportedOperationException ignored) {
                    // Some Bukkit implementations do not expose a refreshable command tree.
                }
                s.player.sendMessage("§a[nAuth] 验证成功，欢迎进入游戏！");
                if (transfer != null) transfer.request(s.player);
            }
        }
        long now = System.currentTimeMillis();
        boolean checkPoint = ++maintenance % 5 == 0;
        if (checkPoint) changes.values().removeIf(change -> change.expires <= now);
        if (checkPoint) rayQueries.values().removeIf(request -> {
            if (request.deadline > now) return false;
            if (canAdmin(request.sender, "nauth.rayid")) request.sender.sendMessage("§c[nAuth] RayID 查询超时，请重试。");
            return true;
        });
        if (checkPoint) resets.values().removeIf(request -> {
            if (request.deadline > now) return false;
            if (canReset(request.sender)) request.sender.sendMessage("§c[nAuth] 重置请求超时，请重新签发。");
            return true;
        });
        for (Session s : new ArrayList<>(pending.values())) {
            if (s.expires <= now) {
                reject(s, "网页验证超时，请重新连接");
                continue;
            }
            if (s.qr != null && s.qr.isDone()) {
                Future<boolean[]> qr = s.qr;
                s.qr = null;
                maps.show(s.player, qr, origin.startsWith("http://"));
            }
            if (checkPoint) {
                if (!WaitingArea.safe(s.stay.anchor)) reject(s, "验证点已发生变化，请重新连接");
                else s.stay.blind();
            }
        }
    }

    @Override public List<String> onTabComplete(CommandSender sender, Command command, String label, String[] args) {
        if (args.length == 2 && "resetpassword".equalsIgnoreCase(args[0]) && canReset(sender))
            return null; // Allow Bukkit to suggest online players only for authorized resets.
        if (args.length != 1) return Collections.emptyList();
        List<String> options = new ArrayList<>();
        if (sender instanceof Player && !locked((Player) sender)) {
            Collections.addAll(options, "changepassword", "forget", "retry");
            if (sender.hasPermission("nauth.setspawn")) options.add("setspawn");
        }
        if (canAdmin(sender, "nauth.rayid")) options.add("rayid");
        if (canReset(sender)) options.add("resetpassword");
        String prefix = args[0].toLowerCase(Locale.ROOT);
        options.removeIf(option -> !option.startsWith(prefix));
        return options;
    }

    @Override public boolean onCommand(CommandSender sender, Command command, String label, String[] args) {
        if (args.length > 0 && "rayid".equalsIgnoreCase(args[0])) {
            queryRay(sender, args);
            return true;
        }
        if (args.length > 0 && "resetpassword".equalsIgnoreCase(args[0])) {
            resetPassword(sender, args);
            return true;
        }
        if (!(sender instanceof Player)) {
            sender.sendMessage(ready ? "nAuth 运行中，待验证人数 " + pending.size() : "nAuth 未就绪");
            return true;
        }
        Player p = (Player) sender;
        if (args.length > 0 && "changepassword".equalsIgnoreCase(args[0])) {
            if (locked(p)) p.sendMessage("§e[nAuth] 请先完成登录。");
            else if (args.length != 1) p.sendMessage("§e请只输入 /nauth changepassword，密码请在网页中输入。");
            else changePassword(p);
            return true;
        }
        Session s = pending.get(p.getUniqueId());
        if (s != null && s.player == p) prompt(s);
        else if (!locked(p) && args.length == 1 && "retry".equalsIgnoreCase(args[0])) {
            if (transfer != null) transfer.request(p);
            else p.sendMessage("§e[nAuth] 本服未开启登录后跨服。");
        }
        else if (!locked(p) && args.length == 1 && "setspawn".equalsIgnoreCase(args[0])) {
            if (p.hasPermission("nauth.setspawn")) area.setPoint(p);
            else p.sendMessage("§c你没有设置验证点的权限。");
        }
        else if (!locked(p) && args.length == 1 && "forget".equalsIgnoreCase(args[0])) {
            if (ready) web.send("FORGET " + p.getUniqueId());
            else p.sendMessage("§c验证服务不可用");
        } else p.sendMessage("§a[nAuth] 使用 /nauth changepassword 修改密码，/nauth forget 撤销免密登录。");
        return true;
    }
}
