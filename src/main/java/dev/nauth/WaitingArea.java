package dev.nauth;

import org.bukkit.*;
import org.bukkit.configuration.InvalidConfigurationException;
import org.bukkit.configuration.file.FileConfiguration;
import org.bukkit.configuration.file.YamlConfiguration;
import org.bukkit.entity.Player;
import org.bukkit.event.player.PlayerTeleportEvent;
import org.bukkit.persistence.PersistentDataType;
import org.bukkit.potion.PotionEffect;
import org.bukkit.potion.PotionEffectType;
import org.bukkit.util.Vector;

import java.util.UUID;

/** Runs entirely on the Bukkit main thread. No block edits or per-tick teleports. */
final class WaitingArea {
    private final NAuth plugin;
    private final NamespacedKey returnKey;
    private Location automatic;
    private Player moving;
    private Location destination;

    WaitingArea(NAuth plugin) {
        this.plugin = plugin;
        returnKey = new NamespacedKey(plugin, "return_state");
    }

    private static boolean air(Material type) {
        return type == Material.AIR || type == Material.CAVE_AIR || type == Material.VOID_AIR;
    }

    // Conservative across Bukkit versions. A solid material can still be a slab, stair or fence.
    private static boolean floor(Material type) {
        String name = type.name();
        if (name.endsWith("_PLANKS") || name.endsWith("_LOG") || name.endsWith("_WOOL")
                || name.endsWith("_CONCRETE") || name.endsWith("_STAINED_GLASS")
                || name.endsWith("_TERRACOTTA")) return true;
        switch (name) {
            case "STONE": case "SMOOTH_STONE": case "STONE_BRICKS": case "BRICKS":
            case "GRASS_BLOCK": case "DIRT": case "COARSE_DIRT": case "PODZOL":
            case "SAND": case "RED_SAND": case "SANDSTONE": case "GRAVEL":
            case "GRANITE": case "ANDESITE": case "DIORITE": case "COBBLESTONE":
            case "GLASS": case "BARRIER": case "BEDROCK": case "OBSIDIAN":
            case "IRON_BLOCK": case "GOLD_BLOCK": case "DIAMOND_BLOCK": case "EMERALD_BLOCK":
            case "DEEPSLATE": case "QUARTZ_BLOCK": case "NETHERRACK": case "END_STONE":
            case "TERRACOTTA": case "SNOW_BLOCK": case "MOSS_BLOCK": case "MYCELIUM":
                return true;
            default: return false;
        }
    }

    static boolean safe(Location point) {
        if (point == null || !point.isWorldLoaded()) return false;
        World world = point.getWorld();
        int x = point.getBlockX(), y = point.getBlockY(), z = point.getBlockZ();
        if (y < -64 || y >= world.getMaxHeight() - 1 || Math.abs((long)x) >= 30000000
                || Math.abs((long)z) >= 30000000 || !world.getWorldBorder().isInside(point)) return false;
        return floor(world.getBlockAt(x, y - 1, z).getType())
                && air(world.getBlockAt(x, y, z).getType())
                && air(world.getBlockAt(x, y + 1, z).getType());
    }

    private static Location center(World world, int x, int y, int z) {
        return new Location(world, x + 0.5, y, z + 0.5);
    }

    Location point() {
        FileConfiguration config = plugin.getConfig();
        String name = config.getString("waiting-point.world", "").trim();
        if (!name.isEmpty()) {
            World world = Bukkit.getWorld(name);
            if (world == null) return null;
            Location fixed = center(world, config.getInt("waiting-point.x"),
                    config.getInt("waiting-point.y"), config.getInt("waiting-point.z"));
            return safe(fixed) ? fixed : null;
        }
        if (safe(automatic)) return automatic.clone();
        World world = Bukkit.getWorlds().get(0);
        Location spawn = world.getSpawnLocation();
        for (int r = 0; r <= 8; r++) {
            for (int dx = -r; dx <= r; dx++) for (int dz = -r; dz <= r; dz++) {
                if (Math.max(Math.abs(dx), Math.abs(dz)) != r) continue;
                int x = spawn.getBlockX() + dx, z = spawn.getBlockZ() + dz;
                int top = world.getHighestBlockYAt(x, z);
                for (int y = top + 1; y >= top - 1; y--) {
                    Location candidate = center(world, x, y, z);
                    if (safe(candidate)) {
                        automatic = candidate;
                        return candidate.clone();
                    }
                }
            }
        }
        return null;
    }

    void setPoint(Player p) {
        Location at = p.getLocation();
        Location candidate = center(p.getWorld(), at.getBlockX(), at.getBlockY(), at.getBlockZ());
        if (!safe(candidate)) {
            p.sendMessage("§c请选择完整方块（如石头），上方留出两格空气。");
            return;
        }
        FileConfiguration config = plugin.getConfig();
        config.set("waiting-point.world", p.getWorld().getName());
        config.set("waiting-point.x", candidate.getBlockX());
        config.set("waiting-point.y", candidate.getBlockY());
        config.set("waiting-point.z", candidate.getBlockZ());
        plugin.saveConfig();
        p.sendMessage("§a[nAuth] 已设置验证点，下一次进服生效。");
    }

    boolean allows(PlayerTeleportEvent e) {
        return e.getPlayer() == moving && e.getCause() == PlayerTeleportEvent.TeleportCause.PLUGIN
                && destination != null && destination.equals(e.getTo());
    }

    private boolean teleport(Player p, Location to) {
        if (moving != null) return false;
        moving = p;
        destination = to.clone();
        try {
            return p.teleport(to.clone(), PlayerTeleportEvent.TeleportCause.PLUGIN)
                    && p.getWorld().equals(to.getWorld()) && p.getLocation().distanceSquared(to) < 0.000001;
        } finally {
            moving = null;
            destination = null;
        }
    }

    // Store the original position alongside player data so an autosave or disconnect in
    // the waiting area cannot turn it into the player's permanent login location.
    private YamlConfiguration snapshot(Player p) {
        YamlConfiguration data = new YamlConfiguration();
        String old = p.getPersistentDataContainer().get(returnKey, PersistentDataType.STRING);
        if (old != null) {
            try {
                data.loadFromString(old);
            } catch (InvalidConfigurationException ex) {
                throw new IllegalStateException("无法读取验证前状态", ex);
            }
            return data;
        }
        Location at = p.getLocation();
        data.set("world", p.getWorld().getUID().toString());
        data.set("x", at.getX());
        data.set("y", at.getY());
        data.set("z", at.getZ());
        data.set("yaw", at.getYaw());
        data.set("pitch", at.getPitch());
        data.set("walk", p.getWalkSpeed());
        data.set("fly", p.getFlySpeed());
        data.set("collidable", p.isCollidable());
        data.set("blindness", p.getPotionEffect(PotionEffectType.BLINDNESS));
        p.getPersistentDataContainer().set(returnKey, PersistentDataType.STRING, data.saveToString());
        return data;
    }

    final class Stay {
        final Location anchor;
        private final Player player;
        private final YamlConfiguration original;

        Stay(Player player, Location anchor) {
            this.player = player;
            this.anchor = anchor;
            this.original = snapshot(player);
        }

        boolean enter() {
            if (player.isInsideVehicle() && !player.leaveVehicle()) return false;
            if (player.isGliding()) player.setGliding(false);
            player.setVelocity(new Vector());
            player.setWalkSpeed(0);
            player.setFlySpeed(0);
            player.setCollidable(false);
            player.removePotionEffect(PotionEffectType.BLINDNESS);
            blind();
            if (!teleport(player, anchor) || !player.hasPotionEffect(PotionEffectType.BLINDNESS)) return false;
            player.setFallDistance(0);
            return true;
        }

        void blind() {
            PotionEffect effect = player.getPotionEffect(PotionEffectType.BLINDNESS);
            if (effect == null || effect.getDuration() < 60)
                player.addPotionEffect(new PotionEffect(PotionEffectType.BLINDNESS, 160, 0, false, false, false));
        }

        boolean leave() {
            try {
                World world = Bukkit.getWorld(UUID.fromString(original.getString("world")));
                if (world == null || !player.isOnline()) return false;
                Location back = new Location(world, original.getDouble("x"), original.getDouble("y"),
                        original.getDouble("z"), (float) original.getDouble("yaw"), (float) original.getDouble("pitch"));
                if (!teleport(player, back)) return false;
                player.getPersistentDataContainer().remove(returnKey);
                return true;
            } finally {
                player.setWalkSpeed((float) original.getDouble("walk"));
                player.setFlySpeed((float) original.getDouble("fly"));
                player.setCollidable(original.getBoolean("collidable"));
                player.removePotionEffect(PotionEffectType.BLINDNESS);
                PotionEffect previous = (PotionEffect) original.get("blindness");
                if (previous != null) player.addPotionEffect(previous);
            }
        }
    }
}
