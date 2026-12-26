import dev.nauth.NAuth;
import dev.nauth.protocol.SessionMessage;
import java.io.ByteArrayInputStream;
import java.io.DataInputStream;
import java.io.InputStreamReader;
import java.net.*;
import java.net.http.*;
import java.nio.charset.StandardCharsets;
import java.util.Map;
import java.util.Queue;
import org.bukkit.Location;
import org.bukkit.Material;
import org.bukkit.inventory.ItemStack;
import org.bukkit.inventory.meta.MapMeta;
import org.bukkit.map.MapPalette;
import org.mockbukkit.mockbukkit.map.MapViewMock;
import org.mockbukkit.mockbukkit.map.MapCanvasMock;
import com.google.zxing.BinaryBitmap;
import com.google.zxing.RGBLuminanceSource;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import org.bukkit.configuration.file.YamlConfiguration;
import org.bukkit.plugin.Plugin;
import org.bukkit.potion.PotionEffect;
import org.bukkit.potion.PotionEffectType;
import org.bukkit.event.player.*;
import org.mockbukkit.mockbukkit.*;
import org.mockbukkit.mockbukkit.entity.PlayerMock;

public class Smoke {
    // MockBukkit leaves map center accessors unimplemented.
    static final class MapServer extends ServerMock {
        MapViewMock view;
        @Override public MapViewMock createMap(org.bukkit.World world) {
            if (view != null) throw new AssertionError("allocated multiple map IDs");
            return view = new MapViewMock(world, 7) {
                int x, z;
                @Override public void setCenterX(int n) { x = n; }
                @Override public void setCenterZ(int n) { z = n; }
                @Override public int getCenterX() { return x; }
                @Override public int getCenterZ() { return z; }
            };
        }
        @Override public MapViewMock getMap(int id) { return id == 7 ? view : null; }
    }

    @SuppressWarnings("deprecation")
    static void scanMap(MapServer server, PlayerMock p, Object token) throws Exception {
        for (int i = 0; i < 100 && p.getInventory().getItemInMainHand().getType() != Material.FILLED_MAP; i++) {
            Thread.sleep(10);
            server.getScheduler().performTicks(2);
        }
        var item = p.getInventory().getItemInMainHand();
        if (item.getType() != Material.FILLED_MAP || !(item.getItemMeta() instanceof MapMeta meta)
                || meta.getMapView() != server.view || !server.view.isLocked())
            throw new AssertionError("missing login map");
        var renderer = server.view.getRenderers().get(0);
        if (!renderer.isContextual()) throw new AssertionError("public QR");
        var canvas = new MapCanvasMock(server.view) {};
        renderer.render(server.view, canvas, p);
        var rgb = new int[128*128];
        for (int y=0; y<128; y++) for (int x=0; x<128; x++)
            rgb[y*128+x] = MapPalette.getColor(canvas.getPixel(x,y)).getRGB();
        var image = new BinaryBitmap(new HybridBinarizer(new RGBLuminanceSource(128,128,rgb)));
        if (!new QRCodeReader().decode(image).getText().equals("http://127.0.0.1:8790/#"+token))
            throw new AssertionError("QR does not match current web session");
    }

    static final class NetworkPlayer extends PlayerMock {
        int transfers;
        int commandRefreshes;
        byte[] reply;
        NetworkPlayer(ServerMock server) { super(server, "WebTester"); }

        @Override public void updateCommands() { commandRefreshes++; }

        @Override public void sendPluginMessage(Plugin plugin, String channel, byte[] data) {
            super.sendPluginMessage(plugin, channel, data);
            if (hasPotionEffect(PotionEffectType.BLINDNESS) || getWalkSpeed()==0)
                throw new AssertionError("message before player restoration");
            if (SessionMessage.CHANNEL.equals(channel)) {
                if (reply != null) throw new AssertionError("duplicate grant");
                reply = data;
                return;
            }
            if (!"BungeeCord".equals(channel)) throw new AssertionError("unexpected channel");
            try (var input = new DataInputStream(new ByteArrayInputStream(data))) {
                if (!"Connect".equals(input.readUTF()) || !"hub-2".equals(input.readUTF()) || input.available()!=0)
                    throw new AssertionError("invalid transfer message");
            } catch (java.io.IOException error) { throw new AssertionError(error); }
            if (reply == null) throw new AssertionError("transfer before grant");
            transfers++;
        }
    }
    static Object field(Object o, String name) throws Exception {
        var f = (o instanceof NAuth ? NAuth.class : o.getClass()).getDeclaredField(name);
        f.setAccessible(true);
        return f.get(o);
    }
    static void crowdedInventory(MapServer server, NAuth plugin, boolean full) throws Exception {
        var p = new PlayerMock(server, full ? "FullPack" : "LastSlot");
        p.setAddress(new InetSocketAddress("127.0.0.1", 25567));
        var inventory = p.getInventory();
        for (int i=0; i<36; i++) inventory.setItem(i, new ItemStack(Material.DIAMOND, i+1));
        if (full) inventory.setItemInOffHand(new ItemStack(Material.SHIELD));
        var before = java.util.Arrays.stream(inventory.getContents())
                .map(item -> item == null ? null : item.clone()).toArray(ItemStack[]::new);
        server.addPlayer(p);
        var session = ((Map<?,?>)field(plugin, "pending")).get(p.getUniqueId());
        if (full) {
            for (int i=0; i<100 && field(session, "qr")!=null; i++) {
                Thread.sleep(10);
                server.getScheduler().performTicks(2);
            }
            if (field(session, "qr")!=null || !java.util.Arrays.equals(before, inventory.getContents()))
                throw new AssertionError("full inventory changed");
        } else scanMap(server, p, field(session, "token"));
        var expires = session.getClass().getDeclaredField("expires");
        expires.setAccessible(true);
        expires.setLong(session, 0);
        server.getScheduler().performTicks(2);
        if (p.isOnline() || !java.util.Arrays.equals(before, inventory.getContents()))
            throw new AssertionError("inventory not restored on timeout");
    }
    static String drainMessages(org.mockbukkit.mockbukkit.command.MessageTarget sender) {
        var text = new StringBuilder();
        for (String line; (line = sender.nextMessage()) != null;) text.append(line).append('\n');
        return text.toString();
    }

    static void awaitQueries(MapServer server, Map<?,?> queries) throws Exception {
        for (int i=0; i<100 && !queries.isEmpty(); i++) {
            Thread.sleep(10);
            server.getScheduler().performTicks(2);
        }
        if (!queries.isEmpty()) throw new AssertionError("RayID query timed out");
    }

    static void lookupRay(MapServer server, NAuth plugin, PlayerMock player, PlayerMock pending, String ray) throws Exception {
        var command = plugin.getCommand("nauth");
        var queries = (Map<?,?>)field(plugin, "rayQueries");
        var console = server.getConsoleSender();
        String[] args = {"RayID", ray.toUpperCase(java.util.Locale.ROOT)};
        drainMessages(console);
        command.execute(console, "nauth", new String[]{"rayid", "not-a-ray"});
        String usage = drainMessages(console);
        if (!queries.isEmpty() || !usage.contains("16 位")) throw new AssertionError("invalid RayID response: " + usage);
        pending.setOp(true);
        command.execute(pending, "nauth", args);
        pending.setOp(false);
        command.execute(player, "nauth", args);
        if (!queries.isEmpty() || command.tabComplete(player, "nauth", new String[]{"ra"}).contains("rayid"))
            throw new AssertionError("RayID exposed to ordinary player or unverified OP");
        var permission = player.addAttachment(plugin, "nauth.rayid", true);
        if (!command.tabComplete(player, "nauth", new String[]{"ra"}).contains("rayid")
                || !command.tabComplete(player, "nauth", new String[]{"rayid", ""}).isEmpty())
            throw new AssertionError("RayID completion did not respect permissions");
        drainMessages(player);
        command.execute(player, "nauth", args);
        if (queries.size()!=1) throw new AssertionError("delegated RayID permission ignored");
        player.removeAttachment(permission);
        awaitQueries(server, queries);
        if (drainMessages(player).contains(ray)) throw new AssertionError("RayID delivered after permission revoked");
        player.setOp(true);
        command.execute(player, "nauth", args);
        command.execute(console, "nauth", args);
        if (queries.size()!=2) throw new AssertionError("OP or console denied RayID lookup");
        awaitQueries(server, queries);
        for (String answer : new String[]{drainMessages(console), drainMessages(player)}) {
            if (!answer.contains(ray) || !answer.contains("/api/session") || !answer.contains("HTTP 410")
                    || !answer.contains("链接已失效")) throw new AssertionError("incomplete RayID result: " + answer);
        }
        command.execute(console, "nauth", new String[]{"rayid", "0000000000000000"});
        awaitQueries(server, queries);
        if (!drainMessages(console).contains("未找到")) throw new AssertionError("missing RayID not reported");
        player.setOp(false);
    }

    static void adminReset(MapServer server, NAuth plugin, PlayerMock admin, PlayerMock target) throws Exception {
        var resets = (Map<?,?>)field(plugin, "resets");
        var command = plugin.getCommand("nauth");
        var args = new String[]{"resetpassword", target.getName()};
        plugin.onCommand(admin, command, "nauth", args);
        if (!resets.isEmpty()) throw new AssertionError("regular user allowed to reset");
        target.setOp(true);
        plugin.onCommand(target, command, "nauth", new String[]{"resetpassword", admin.getName()});
        if (!resets.isEmpty()) throw new AssertionError("unverified op allowed to reset");
        target.setOp(false);
        // Seed only the isolated MockBukkit database, using the packaged web runtime.
        var seed = new ProcessBuilder("node", "--input-type=module", "-e", """
            import { Accounts } from './runtime/accounts.mjs';
            const accounts = new Accounts('nauth.sqlite');
            const session = { uuid: process.argv[1], player: process.argv[2] };
            accounts.commit(session, await accounts.newPassword('fixture-password'), null, true, 1);
            accounts.close();
            """, target.getUniqueId().toString(), target.getName())
                .directory(plugin.getDataFolder()).inheritIO().start();
        if (seed.waitFor()!=0) throw new AssertionError("test account setup failed");
        var console = server.getConsoleSender();
        plugin.onCommand(console, command, "nauth", args);
        for (int i=0; i<100 && !resets.isEmpty(); i++) {
            Thread.sleep(10);
            server.getScheduler().performTicks(2);
        }
        if (!resets.isEmpty() || target.isOnline()) throw new AssertionError("pending login survived reset");
        boolean issued = false;
        for (String message; (message=console.nextMessage())!=null;) {
            if (message.matches("[A-Za-z0-9_-]{22}")) issued = true;
        }
        if (!issued) throw new AssertionError("missing reset code");
        admin.setOp(true);
        plugin.onCommand(admin,command,"nauth",new String[]{"resetpassword",target.getUniqueId().toString()});
        if (resets.size()!=1) throw new AssertionError("verified op denied");
        for (int i=0; i<100 && !resets.isEmpty(); i++) {
            Thread.sleep(10);
            server.getScheduler().performTicks(2);
        }
        if (!resets.isEmpty()) throw new AssertionError("offline reset timed out");
    }
    public static void main(String[] args) throws Exception {
        runSmoke(false, false);
        runSmoke(true, false);
        runSmoke(false, true);
    }
    @SuppressWarnings("unchecked")
    static void runSmoke(boolean proxy, boolean closed) throws Exception {
        var server = MockBukkit.mock(new MapServer());
        try {
            var settings = YamlConfiguration.loadConfiguration(new InputStreamReader(
                    NAuth.class.getResourceAsStream("/config.yml"), StandardCharsets.UTF_8));
            if (proxy) {
                settings.set("transfer.enabled", true);
                settings.set("transfer.target", "hub-2");
                settings.set("transfer.delay-ticks", 8);
                settings.set("captcha-mode", "strict");
            } else if (closed) {
                settings.set("allow-registration", false);
            } else {
                // The initial release had none of these settings.
                for (String key : new String[]{"transfer", "qr-map", "captcha-mode", "allow-registration"})
                    settings.set(key, null);
            }
            NAuth plugin = MockBukkit.loadWithConfig(NAuth.class, settings);
            for (int i=0; i<100 && !(boolean)field(plugin, "ready"); i++) {
                Thread.sleep(50);
                server.getScheduler().performTicks(2);
            }
            if (!(boolean)field(plugin, "ready")) throw new AssertionError("web not started");
            var p = new NetworkPlayer(server);
            p.setAddress(new InetSocketAddress("127.0.0.1",25565));
            var world = p.getWorld();
            var back = new Location(world, 19.75, 80.5, 29.25, 65, 12);
            world.getBlockAt(19,80,29).setType(Material.STONE_SLAB);
            p.setLocation(back.clone());
            p.setWalkSpeed(0.31f);
            p.setFlySpeed(0.12f);
            p.setCollidable(true);
            var target = new Location(world, 7.5, 90, -4.5, 0, 45);
            world.getBlockAt(7,89,-5).setType(Material.STONE);
            var config = plugin.getConfig();
            config.set("waiting-point.world",world.getName());
            config.set("waiting-point.x",7);
            config.set("waiting-point.y",90);
            config.set("waiting-point.z",-5);
            var sword = new ItemStack(Material.DIAMOND_SWORD);
            var shield = new ItemStack(Material.SHIELD);
            p.getInventory().setItemInMainHand(sword.clone());
            p.getInventory().setItemInOffHand(shield.clone());
            server.addPlayer(p);
            byte[] nonce = new byte[SessionMessage.NONCE_BYTES];
            if (proxy) server.getMessenger().dispatchIncomingMessage(p, SessionMessage.CHANNEL,
                    SessionMessage.challenge(p.getUniqueId(), nonce));
            if (!p.getLocation().equals(target)) throw new AssertionError("unsafe landing: "+p.getLocation());
            if (!p.hasPotionEffect(PotionEffectType.BLINDNESS) || p.getWalkSpeed()!=0 || p.getFlySpeed()!=0
                    || p.isCollidable()) throw new AssertionError("not frozen");
            p.clearTeleported();
            for (int i = 0; i < 100; ++i) {
                var move = new PlayerMoveEvent(p,target.clone(),target.clone().add(0.25,0.4,0));
                server.getPluginManager().callEvent(move);
                if (!move.isCancelled() || !move.getFrom().equals(target)) throw new AssertionError("movement allowed");
            }
            var look = target.clone();
            look.setYaw(90);
            var head = new PlayerMoveEvent(p,target.clone(),look);
            server.getPluginManager().callEvent(head);
            if (head.isCancelled()) throw new AssertionError("look caused correction");
            var other = new PlayerTeleportEvent(p,target.clone(),back.clone(),PlayerTeleportEvent.TeleportCause.PLUGIN);
            server.getPluginManager().callEvent(other);
            if (!other.isCancelled()) throw new AssertionError("foreign teleport allowed");
            p.removePotionEffect(PotionEffectType.BLINDNESS);
            server.getScheduler().performTicks(15);
            if (p.hasTeleported() || !p.hasPotionEffect(PotionEffectType.BLINDNESS)) throw new AssertionError("maintenance");
            var session = ((Map<?,?>)field(plugin, "pending")).get(p.getUniqueId());
            var token = field(session, "token");
            var changes = (Map<?,?>)field(plugin, "changes");
            plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"changepassword"});
            if (!changes.isEmpty()) throw new AssertionError("password change before login");
            scanMap(server, p, token);
            if (!p.getInventory().getItemInOffHand().getType().isAir()) throw new AssertionError("offhand obstructed");
            var held = new PlayerItemHeldEvent(p, 0, 1);
            server.getPluginManager().callEvent(held);
            if (!held.isCancelled()) throw new AssertionError("map slot switch allowed");
            var cmd = new PlayerCommandPreprocessEvent(p,"/op WebTester");
            server.getPluginManager().callEvent(cmd);
            if(!cmd.isCancelled()) throw new AssertionError("command allowed");
            var names = new java.util.ArrayList<>(java.util.List.of("nauth", "op", "help"));
            server.getPluginManager().callEvent(new PlayerCommandSendEvent(p, names));
            if (!names.equals(java.util.List.of("nauth"))) throw new AssertionError("unexpected login commands");
            var tab = new org.bukkit.event.server.TabCompleteEvent(p, "/msg ", new java.util.ArrayList<>(java.util.List.of("Other")));
            server.getPluginManager().callEvent(tab);
            if (!tab.isCancelled() || !tab.getCompletions().isEmpty()) throw new AssertionError("unverified tab complete");
            plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"retry"});
            server.getScheduler().performTicks(10);
            if (p.transfers != 0 || p.reply != null) throw new AssertionError("unauthenticated transfer");
            var http = HttpClient.newHttpClient();
            var origin = "http://127.0.0.1:8790";
            var request = HttpRequest.newBuilder(URI.create(origin+"/api/session"))
                .header("Origin",origin).header("Content-Type","application/json")
                .POST(HttpRequest.BodyPublishers.ofString("{\"ticket\":\""+token+"\"}")).build();
            var reply=http.send(request,HttpResponse.BodyHandlers.ofString());
            System.out.println(reply.statusCode()+" "+reply.body());
            if (closed) {
                if (reply.statusCode()!=403 || !p.isOnline() || p.getWalkSpeed()!=0)
                    throw new AssertionError("registration policy ignored");
                p.disconnect();
                System.out.println("Smoke OK (registration closed)");
                return;
            }
            if(!reply.body().contains("WebTester")) throw new AssertionError("missing session");
            String mode = proxy ? "strict" : "click";
            if (!reply.body().contains("\"captchaMode\":\"" + mode + "\"")) throw new AssertionError("wrong captcha mode");
            p.disconnect();
            if (!sword.equals(p.getInventory().getItemInMainHand()) || !shield.equals(p.getInventory().getItemInOffHand()))
                throw new AssertionError("hands not restored on quit");
            Thread.sleep(150);
            var diagnostics = new java.util.concurrent.LinkedBlockingQueue<String>();
            var handler = new java.util.logging.Handler() {
                public void publish(java.util.logging.LogRecord record) {
                    if (record.getMessage().contains("RayID=")) diagnostics.add(record.getMessage());
                }
                public void flush() {}
                public void close() {}
            };
            plugin.getLogger().addHandler(handler);
            String ray;
            try {
                var expired = http.send(request, HttpResponse.BodyHandlers.ofString());
                if (expired.statusCode()!=410) throw new AssertionError("stale link");
                ray = expired.headers().firstValue("X-Ray-ID").orElseThrow();
                String logged = diagnostics.poll(3, java.util.concurrent.TimeUnit.SECONDS);
                if (!ray.matches("[a-f0-9]{16}") || !expired.body().contains(ray) || logged == null
                        || !logged.contains("RayID=" + ray + " path=/api/session status=410") || logged.contains(token.toString()))
                    throw new AssertionError("RayID missing from Bukkit log or unsafe session data");
            } finally {
                plugin.getLogger().removeHandler(handler);
            }
            if (p.hasPotionEffect(PotionEffectType.BLINDNESS) || p.getWalkSpeed()!=.31f
                    || p.getFlySpeed()!=.12f || !p.isCollidable()) throw new AssertionError("quit cleanup");
            if (!p.reconnect()) throw new AssertionError("reconnect failed");
            nonce[0] = 42;
            byte[] challenge = SessionMessage.challenge(p.getUniqueId(), nonce);
            if (proxy) server.getMessenger().dispatchIncomingMessage(p, SessionMessage.CHANNEL, challenge);
            var second = ((Map<?,?>)field(plugin, "pending")).get(p.getUniqueId());
            var peer = new PlayerMock(server, "SecondTester");
            peer.setAddress(new InetSocketAddress("127.0.0.1",25566));
            peer.addPotionEffect(new PotionEffect(PotionEffectType.BLINDNESS, 300, 2));
            server.addPlayer(peer);
            var peerSession = ((Map<?,?>)field(plugin, "pending")).get(peer.getUniqueId());
            scanMap(server, peer, field(peerSession, "token"));
            scanMap(server, p, field(second, "token"));
            if (p.canSee(peer) || peer.canSee(p)) throw new AssertionError("waiting players overlap");
            var replies = (Queue<String>)field(field(plugin, "web"), "replies");
            // Simulate the authenticated web response at the game-side IPC boundary.
            replies.add("PASS "+p.getUniqueId()+" "+token);
            server.getScheduler().performTicks(2);
            if (!p.getLocation().equals(target) || p.reply != null) throw new AssertionError("stale session accepted");
            replies.add("PASS "+p.getUniqueId()+" "+field(second, "token"));
            server.getScheduler().performTicks(2);
            if (!p.getLocation().equals(target) || p.reply != null) throw new AssertionError("out-of-order pass accepted");
            int previousRefreshes = p.commandRefreshes;
            replies.add("CHECK "+p.getUniqueId()+" "+field(second, "token"));
            replies.add("PASS "+p.getUniqueId()+" "+field(second, "token"));
            server.getScheduler().performTicks(2);
            if (p.commandRefreshes <= previousRefreshes) throw new AssertionError("command tree not refreshed");
            var restored = new java.util.ArrayList<>(java.util.List.of("nauth", "help"));
            server.getPluginManager().callEvent(new PlayerCommandSendEvent(p, restored));
            if (!restored.contains("help")) throw new AssertionError("commands still hidden");
            if (proxy) server.getMessenger().dispatchIncomingMessage(p, SessionMessage.CHANNEL, challenge);
            if (!p.getLocation().equals(back)) throw new AssertionError("return failed: "+p.getLocation());
            if (!sword.equals(p.getInventory().getItemInMainHand()) || !shield.equals(p.getInventory().getItemInOffHand())
                    || p.getInventory().getItem(35) != null || p.getInventory().getItem(34) != null)
                throw new AssertionError("hands not restored after pass");
            if (!p.canSee(peer) || !peer.canSee(p)) throw new AssertionError("visibility not restored");
            var blank = new MapCanvasMock(server.view) {};
            server.view.getRenderers().get(0).render(server.view, blank, p);
            for (int y=0; y<128; y++) for (int x=0; x<128; x++)
                if (blank.getPixel(x,y)!=blank.getPixel(0,0)) throw new AssertionError("QR survived login");
            scanMap(server, peer, field(peerSession, "token"));
            if (p.hasPotionEffect(PotionEffectType.BLINDNESS) || p.getWalkSpeed()!=.31f
                    || p.getFlySpeed()!=.12f || !p.isCollidable()) throw new AssertionError("release cleanup");
            if (p.transfers != 0) throw new AssertionError("transfer delay ignored");
            if (!java.util.Arrays.equals(p.reply, proxy ? SessionMessage.reply(p.getUniqueId(), challenge) : null))
                throw new AssertionError("wrong Velocity session");
            server.getScheduler().performTicks(10);
            if (p.transfers != (proxy ? 1 : 0)) throw new AssertionError("unexpected transfer count "+p.transfers);
            plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"retry"});
            server.getScheduler().performTicks(105);
            if (p.transfers != (proxy ? 1 : 0)) throw new AssertionError("retry cooldown ignored");
            var walk = new PlayerMoveEvent(p,back.clone(),back.clone().add(1,0,0));
            server.getPluginManager().callEvent(walk);
            if (walk.isCancelled()) throw new AssertionError("still locked after pass");
            plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"changepassword","invalid"});
            if (!changes.isEmpty()) throw new AssertionError("chat password accepted");
            plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"changepassword"});
            var change = changes.get(p.getUniqueId());
            String changeId = (String)field(change, "token");
            if (changeId.equals(field(second, "token")) || !changeId.matches("[A-Za-z0-9_-]{43}"))
                throw new AssertionError("invalid change link");
            plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"changepassword"});
            if (changes.get(p.getUniqueId()) != change) throw new AssertionError("missing cooldown");
            // A password action must never be interpreted as a new login.
            replies.add("PASS "+p.getUniqueId()+" "+changeId);
            replies.add("CHANGED "+p.getUniqueId()+" "+token);
            replies.add("CHANGED "+p.getUniqueId()+" "+changeId);
            server.getScheduler().performTicks(12);
            if (changes.get(p.getUniqueId()) != change || !p.getLocation().equals(back)
                    || p.transfers != (proxy ? 1 : 0)) throw new AssertionError("change was treated as login");
            replies.add("CHECK_CHANGE "+p.getUniqueId()+" "+changeId);
            replies.add("CHANGED "+p.getUniqueId()+" "+changeId);
            server.getScheduler().performTicks(2);
            if (!changes.isEmpty()) throw new AssertionError("change not completed");
            crowdedInventory(server, plugin, true);
            crowdedInventory(server, plugin, false);
            lookupRay(server, plugin, p, peer, ray);
            if (!proxy) adminReset(server, plugin, p, peer);
            p.setOp(true);
            plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"setspawn"});
            if (config.getInt("waiting-point.x")!=7) throw new AssertionError("slab accepted");
            world.getBlockAt(19,80,29).setType(Material.STONE);
            p.setLocation(new Location(world,19.1,81,29.2));
            plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"setspawn"});
            if (config.getInt("waiting-point.x")!=19 || config.getInt("waiting-point.y")!=81)
                throw new AssertionError("safe point rejected");
            world.getBlockAt(7,89,-5).setType(Material.STONE_SLAB);
            server.getScheduler().performTicks(12);
            if (peer.isOnline()) throw new AssertionError("unsafe waiting area kept in use");
            if (peer.getPotionEffect(PotionEffectType.BLINDNESS).getAmplifier()!=2)
                throw new AssertionError("previous blindness lost");
            if (proxy) {
                plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"retry"});
                server.getScheduler().performTicks(10);
                if (p.transfers != 2) throw new AssertionError("retry not sent");
                server.getScheduler().performTicks(105);
                plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"retry"});
                plugin.onCommand(p,plugin.getCommand("nauth"),"nauth",new String[]{"changepassword"});
                p.disconnect();
                if (!changes.isEmpty()) throw new AssertionError("change link survived disconnect");
                server.getScheduler().performTicks(12);
                if (p.transfers != 2) throw new AssertionError("transfer after quit");
            }
            System.out.println("Smoke OK (proxy="+proxy+")");
        } finally { MockBukkit.unmock(); }
    }
}
