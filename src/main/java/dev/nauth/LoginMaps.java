package dev.nauth;

import org.bukkit.Bukkit;
import org.bukkit.Material;
import org.bukkit.NamespacedKey;
import org.bukkit.World;
import org.bukkit.configuration.file.YamlConfiguration;
import org.bukkit.entity.Player;
import org.bukkit.inventory.ItemStack;
import org.bukkit.inventory.PlayerInventory;
import org.bukkit.inventory.meta.MapMeta;
import org.bukkit.map.MapCanvas;
import org.bukkit.map.MapPalette;
import org.bukkit.map.MapRenderer;
import org.bukkit.map.MapView;
import org.bukkit.persistence.PersistentDataType;

import java.awt.Color;
import java.io.File;
import java.io.IOException;
import java.util.IdentityHashMap;
import java.util.Map;
import java.util.concurrent.*;
import java.util.logging.Level;

/** One locked map ID, with a separate contextual canvas for each viewer. */
@SuppressWarnings("deprecation") // MapCanvas.setPixel is available back to 1.14.
final class LoginMaps extends MapRenderer implements AutoCloseable {
    private final NAuth plugin;
    private final NamespacedKey marker;
    private final Map<Player, Display> displays = new IdentityHashMap<>();
    private final ThreadPoolExecutor encoder = new ThreadPoolExecutor(0, 1, 30, TimeUnit.SECONDS,
            new ArrayBlockingQueue<>(64), task -> {
                Thread thread = new Thread(task, "nAuth-QR");
                thread.setDaemon(true);
                return thread;
            });
    private MapView view;
    private byte black, white;
    private boolean enabled;

    LoginMaps(NAuth plugin) {
        super(true);
        this.plugin = plugin;
        marker = new NamespacedKey(plugin, "login_map");
        enabled = plugin.getConfig().getBoolean("qr-map.enabled", true);
    }

    boolean enabled() { return enabled; }

    Future<boolean[]> prepare(String url) {
        if (!enabled) return null;
        try {
            return encoder.submit(() -> QrPixels.encode(url));
        } catch (RejectedExecutionException busy) {
            return null; // The chat link is always available.
        }
    }

    private MapView loadMap() throws IOException {
        World world = Bukkit.getWorlds().get(0);
        File file = new File(plugin.getDataFolder(), "qr-map.yml");
        YamlConfiguration saved = YamlConfiguration.loadConfiguration(file);
        MapView map = null;
        if (world.getUID().toString().equals(saved.getString("world")) && saved.isInt("id"))
            map = Bukkit.getMap(saved.getInt("id"));
        // Do not replace an unrelated map after a world reset or partial backup restore.
        if (map == null || !map.isLocked() || !world.equals(map.getWorld())
                || map.getCenterX() != saved.getInt("x") || map.getCenterZ() != saved.getInt("z")) {
            map = Bukkit.createMap(world);
            map.setLocked(true);
            map.setCenterX(ThreadLocalRandom.current().nextInt(-29000000, 29000000));
            map.setCenterZ(ThreadLocalRandom.current().nextInt(-29000000, 29000000));
            saved.set("world", world.getUID().toString());
            saved.set("id", map.getId());
            saved.set("x", map.getCenterX());
            saved.set("z", map.getCenterZ());
            saved.save(file);
        }
        for (MapRenderer renderer : map.getRenderers()) map.removeRenderer(renderer);
        map.addRenderer(this);
        return map;
    }

    void show(Player player, Future<boolean[]> result, boolean localOnly) {
        if (!enabled || !player.isOnline() || player != Bukkit.getPlayer(player.getUniqueId())) return;
        try {
            boolean[] pixels = result.get(); // Only called after isDone() on the game tick.
            if (pixels == null) {
                enabled = false;
                plugin.getLogger().warning("登录链接超出地图二维码容量，请缩短 public-url。已保留聊天链接。");
                return;
            }
            if (view == null) {
                black = MapPalette.matchColor(Color.BLACK);
                white = MapPalette.matchColor(Color.WHITE);
                view = loadMap();
            }
            PlayerInventory inventory = player.getInventory();
            Display display = new Display(inventory, pixels);
            if (display.main != null && display.mainSlot < 0) {
                player.sendMessage("§e背包已满，请点击聊天栏的链接验证。");
                return;
            }
            ItemStack item = new ItemStack(Material.FILLED_MAP);
            MapMeta meta = (MapMeta) item.getItemMeta();
            meta.setMapView(view);
            meta.setDisplayName("§a扫码登录 §7· 请勿分享");
            meta.getPersistentDataContainer().set(marker, PersistentDataType.BYTE, (byte) 1);
            if (!item.setItemMeta(meta)) return;
            displays.put(player, display);
            display.equip(inventory, item);
            player.sendMap(view);
            player.sendMessage(localOnly ? "§e本机调试地址仅限本机打开，请点击聊天链接。"
                    : "§a低头查看地图，手机扫码或点击聊天链接验证。请勿分享二维码。");
        } catch (InterruptedException ex) {
            Thread.currentThread().interrupt();
        } catch (IOException | ExecutionException | RuntimeException ex) {
            if (view == null) enabled = false;
            release(player);
            plugin.getLogger().log(Level.WARNING, "无法显示二维码，仍可使用聊天链接。", ex);
        }
    }

    @Override public void render(MapView map, MapCanvas canvas, Player viewer) {
        Display display = displays.get(viewer);
        if (display != null && display.canvas == canvas) return;
        for (int y = 0; y < QrPixels.SIDE; y++) {
            for (int x = 0; x < QrPixels.SIDE; x++) {
                boolean dark = display != null && display.pixels[y * QrPixels.SIDE + x];
                canvas.setPixel(x, y, dark ? black : white);
            }
        }
        if (display != null) display.canvas = canvas;
    }

    boolean marked(ItemStack item) {
        return item != null && item.getType() == Material.FILLED_MAP && item.hasItemMeta()
                && item.getItemMeta().getPersistentDataContainer().has(marker, PersistentDataType.BYTE);
    }

    // Also handles a map left in player data by an autosave followed by a crash.
    void clearLeftovers(Player player) {
        PlayerInventory inventory = player.getInventory();
        for (int i = 0; i < inventory.getSize(); i++)
            if (marked(inventory.getItem(i))) inventory.setItem(i, null);
    }

    private boolean release(Player player) {
        Display display = displays.remove(player);
        if (display == null) return false;
        clearLeftovers(player);
        display.restore(player.getInventory());
        return true;
    }

    void remove(Player player) {
        if (release(player) && player.isOnline()) player.sendMap(view); // Clear the client cache.
    }

    @Override public void close() {
        encoder.shutdownNow();
        if (view != null) view.removeRenderer(this);
        displays.clear();
    }

    private static final class Display {
        final boolean[] pixels;
        final int held, mainSlot, offSlot;
        private static final int OFF_HAND = 40;
        final ItemStack main, off;
        MapCanvas canvas;

        Display(PlayerInventory inv, boolean[] pixels) {
            this.pixels = pixels;
            held = inv.getHeldItemSlot();
            main = copy(inv.getItem(held));
            off = copy(inv.getItemInOffHand());
            int spare = main == null ? -1 : spare(inv, -1);
            mainSlot = main != null && spare < 0 && off == null ? OFF_HAND : spare;
            offSlot = off == null ? -1 : spare(inv, mainSlot);
        }

        private static boolean empty(ItemStack item) { return item == null || item.getType() == Material.AIR; }
        private static ItemStack copy(ItemStack item) { return empty(item) ? null : item.clone(); }

        private int spare(PlayerInventory inv, int skip) {
            for (int i = 35; i >= 0; i--) {
                if (i == held || i == skip) continue;
                ItemStack item = inv.getItem(i);
                if (empty(item)) return i;
            }
            return -1;
        }

        // Keep originals in real inventory slots throughout the session, including autosaves.
        void equip(PlayerInventory inv, ItemStack map) {
            if (mainSlot >= 0) inv.setItem(mainSlot, main);
            inv.setItem(held, map);
            if (offSlot >= 0) {
                inv.setItem(offSlot, off);
                inv.setItemInOffHand(null);
            }
        }

        void restore(PlayerInventory inv) {
            if (mainSlot >= 0 && main.equals(inv.getItem(mainSlot)) && empty(inv.getItem(held))) {
                inv.setItem(held, inv.getItem(mainSlot));
                inv.setItem(mainSlot, null);
            }
            if (offSlot >= 0 && off.equals(inv.getItem(offSlot)) && empty(inv.getItemInOffHand())) {
                inv.setItemInOffHand(inv.getItem(offSlot));
                inv.setItem(offSlot, null);
            }
        }
    }
}
